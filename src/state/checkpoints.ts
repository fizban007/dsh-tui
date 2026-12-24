import { execFile, spawn } from 'node:child_process'
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join, relative, resolve } from 'node:path'

/**
 * Per-turn rewind checkpoints.
 *
 * `/rewind [n]` has to restore two things: the conversation (the session log, cut
 * back to before turn N — the bridge's `session/fork` does that half) and the
 * working tree (what this module captures). A checkpoint is therefore a git tree
 * id of the repository at the moment a turn finished, keyed by the session and the
 * turn it ended.
 *
 * A session that is opened or resumed after turns have already happened has no
 * checkpoints for them (this TUI never saw their `turn/end`), so the tree as it
 * stands at that moment is recorded as a *baseline* for the turn count so far —
 * the boundary before the next turn. That is what makes `/rewind 1` work after one
 * more turn on a resumed session; earlier turns stay unreachable and `/rewind`
 * says so.
 *
 * The tree is taken through a **temporary git index** (`GIT_INDEX_FILE`), so the
 * user's own index — what they have staged — is never touched: the snapshot is
 * `git add -A` into a throwaway index followed by `git write-tree`. The objects it
 * writes live in the repository's object store like any other loose object, so the
 * tree id stays resolvable for a later restore.
 *
 * Both halves run at the **repository root** (`git rev-parse --show-toplevel`), so a
 * session whose working directory is a subdirectory still snapshots and restores the
 * whole repository rather than only that subdirectory. A restore removes the files a
 * later turn created except those the target's own `.gitignore` ignores (asked of
 * `git check-ignore` after the target's ignore files are checked out).
 *
 * Neither half runs a repository-configured command: every git call passes
 * `-c core.fsmonitor=false` and nulls each configured `filter.<driver>` that
 * `git config --get-regexp '^filter\.'` reports (`clean`, `smudge`, `process`,
 * `required=false`), and the git environment drops `GIT_CONFIG*` and
 * `GIT_ALTERNATE_OBJECT_DIRECTORIES` — so a repository config or `.gitattributes`
 * the agent wrote cannot run a hook or filter on every snapshot with no approval.
 *
 * Everything here is best-effort: a directory that is not a git work tree, a
 * missing `git`, an unwritable state directory or a corrupt store file yield a
 * result object instead of throwing, because a turn must never fail over a
 * checkpoint.
 */

/** Directory mode for the checkpoint folder (owner only). */
const DIR_MODE = 0o700
/** File mode for a session's checkpoint store: tree ids and turn numbers are private. */
const FILE_MODE = 0o600
/** Checkpoints kept per session; older ones are dropped. */
export const MAX_CHECKPOINTS_PER_SESSION = 50
/** How long one `git` invocation may take before the capture is abandoned. */
const GIT_TIMEOUT_MS = 15_000
/** Environment variables that would point `git` at a different repository or index. */
const GIT_ENV_KEYS = [
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_INDEX_FILE',
  'GIT_COMMON_DIR',
  'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
]
/** Environment variable prefixes that inject git configuration (`GIT_CONFIG_PARAMETERS`, …). */
const GIT_ENV_PREFIXES = ['GIT_CONFIG']

/** One turn boundary: the tree the repository had when turn `turn` finished. */
export interface TurnCheckpoint {
  sessionId: string
  /** 1-based index of the completed turn within the session. */
  turn: number
  /** Event seq of the `turn/end` event, when the session event carried one. */
  seq?: number
  /** Git tree id (`git write-tree`) of the working tree at that boundary. */
  tree: string
  /** Wall-clock capture time, ms since the epoch. */
  createdAt: number
  /**
   * The working tree as it stood just before a `/rewind` was taken from this
   * session at this turn — the state the rewind left behind. `/rewind 0` restores
   * it, so a rewind can be undone from the session that was left (or from the
   * child that continued it). Kept beside `tree` so a rewind never destroys the
   * checkpoint of the turn it came from.
   */
  rewind?: RewindState
}

/** The pre-rewind working tree recorded on a turn's checkpoint. */
export interface RewindState {
  /** Git tree id of the working tree at the moment the rewind was taken. */
  tree: string
  /** Wall-clock capture time, ms since the epoch. */
  createdAt: number
}

export interface CaptureInput {
  sessionId: string
  turn: number
  seq?: number
  /** Directory to snapshot: normally the session's working directory. */
  cwd: string
  env?: NodeJS.ProcessEnv
  /** Override `Date.now()` (tests). */
  now?: () => number
}

export interface CheckpointResult {
  ok: boolean
  /** The checkpoint that was recorded, when capture and persistence succeeded. */
  checkpoint?: TurnCheckpoint
  error?: string
}

function stateBase(env: NodeJS.ProcessEnv): string {
  return env.XDG_STATE_HOME ?? join(env.HOME ?? homedir(), '.local', 'state')
}

/** Directory holding every session's checkpoint store. */
export function checkpointsDir(env: NodeJS.ProcessEnv = process.env): string {
  return join(stateBase(env), 'dsh-tui', 'checkpoints')
}

/** One session's checkpoint store: `$XDG_STATE_HOME/dsh-tui/checkpoints/<session>.json`. */
export function checkpointsPath(sessionId: string, env: NodeJS.ProcessEnv = process.env): string {
  const safe = sessionId.replace(/[^A-Za-z0-9._-]/g, '_')
  return join(checkpointsDir(env), `${safe}.json`)
}

/** A clean environment for `git`: no inherited repository, index or config injection. */
function gitEnv(indexPath: string | undefined): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env }
  for (const key of GIT_ENV_KEYS) delete env[key]
  for (const key of Object.keys(env)) {
    if (GIT_ENV_PREFIXES.some(prefix => key.startsWith(prefix))) delete env[key]
  }
  if (indexPath !== undefined) env.GIT_INDEX_FILE = indexPath
  return env
}

/**
 * Config arguments that stop repository configuration from running a command.
 *
 * `git add -A` and `git checkout-index` honour `.gitattributes` filters, and
 * `core.fsmonitor` runs a hook on worktree operations — so a repository whose
 * `.git/config` (or `.gitattributes`) the agent can write would run its own
 * command on every snapshot and restore, with no approval prompt. Every git call
 * here passes `-c core.fsmonitor=false` and nulls every configured
 * `filter.<driver>` (`clean`, `smudge`, `process`, `required=false`).
 */
async function gitNeutralisers(cwd: string, env: NodeJS.ProcessEnv): Promise<string[]> {
  const args: string[] = ['-c', 'core.fsmonitor=false']
  // `--get-regexp` exits 1 when nothing matches, which is the common case.
  const listed = await rawGitChecked(['config', '--get-regexp', '--name-only', '^filter\\.'], cwd, env)
  if (!listed.ok) return args
  const drivers = new Set<string>()
  for (const line of listed.stdout.split('\n')) {
    const match = /^filter\.(.+)\.(clean|smudge|process|required)$/.exec(line.trim())
    if (match?.[1] !== undefined && match[1].length > 0) drivers.add(match[1])
  }
  for (const driver of [...drivers].sort()) {
    args.push(
      '-c', `filter.${driver}.clean=`,
      '-c', `filter.${driver}.smudge=`,
      '-c', `filter.${driver}.process=`,
      '-c', `filter.${driver}.required=false`,
    )
  }
  return args
}

/** Run a git command with {@link gitNeutralisers} prepended to its arguments. */
async function gitChecked(args: string[], cwd: string, env: NodeJS.ProcessEnv): Promise<GitRun> {
  return await rawGitChecked([...await gitNeutralisers(cwd, env), ...args], cwd, env)
}

/** Stdout of a neutralised git command (trimmed), or `undefined` when it failed. */
async function gitStdout(args: string[], cwd: string, env: NodeJS.ProcessEnv): Promise<string | undefined> {
  const result = await gitChecked(args, cwd, env)
  return result.ok ? result.stdout.trim() : undefined
}

/**
 * Whether `cwd` is inside a git work tree — the check `/rewind` needs to tell
 * "this directory has no checkpoints because it is not a repository" apart from
 * "this turn was never captured".
 */
export async function isGitWorkTree(cwd: string): Promise<boolean> {
  if (typeof cwd !== 'string' || cwd.length === 0) return false
  const inside = await gitStdout(['rev-parse', '--is-inside-work-tree'], cwd, gitEnv(undefined))
  return inside === 'true'
}

/**
 * The repository root of `cwd` (`git rev-parse --show-toplevel`), or `undefined`
 * when `cwd` is not inside a git work tree.
 *
 * Snapshots and restores run here rather than in `cwd`, so a session whose working
 * directory is a subdirectory still snapshots and restores the **whole** repository:
 * `git ls-tree -r` and `git checkout-index -a` are relative to the current directory
 * unless they are run at the top level.
 */
export async function gitRepoRoot(cwd: string): Promise<string | undefined> {
  if (typeof cwd !== 'string' || cwd.length === 0) return undefined
  const result = await gitChecked(['rev-parse', '--show-toplevel'], cwd, gitEnv(undefined))
  if (!result.ok) return undefined
  const root = result.stdout.trim()
  return root.length > 0 ? resolve(root) : undefined
}

export interface SnapshotResult {
  ok: boolean
  /** The tree id, when the snapshot succeeded. */
  tree?: string
  error?: string
}

/**
 * Copy the repository's own index into our temporary one, so `git add -A` keeps
 * every path git knows to be tracked.
 *
 * `git add -A` decides "ignored" from the index it has: starting from an empty
 * index, a file that is tracked yet matches `.gitignore` (force-added, or ignored
 * only later) is skipped and never reaches the snapshot tree — so an agent's edit
 * to it would survive a rewind. The repository's index already lists those paths
 * (staged additions included), so it is copied verbatim and left untouched; a
 * repository with no index file yet (or an unborn HEAD) falls back to
 * `read-tree HEAD`, and a repository with nothing committed simply seeds nothing.
 */
async function seedTemporaryIndex(root: string, indexPath: string, env: NodeJS.ProcessEnv): Promise<void> {
  const gitPath = await gitStdout(['rev-parse', '--git-path', 'index'], root, gitEnv(undefined))
  const repoIndex = gitPath === undefined ? undefined : resolve(root, gitPath.trim())
  if (repoIndex !== undefined && existsSync(repoIndex)) {
    try {
      copyFileSync(repoIndex, indexPath)
      // The copied index carries the repository's stat cache, and `git add -A`
      // trusts it: an edit that keeps the file size (or lands within the same
      // timestamp tick the index recorded) is taken as unchanged and the snapshot
      // keeps the old blob. Re-enter every entry with no stat data so the add
      // re-hashes each tracked path.
      await clearStatCache(root, env)
      return
    } catch { /* fall back to HEAD below */ }
  }
  // `read-tree HEAD` fails on an unborn branch (nothing to seed), which is fine.
  await gitChecked(['read-tree', 'HEAD'], root, env)
}

/**
 * Re-enter the temporary index's entries without any stat cache
 * (`ls-files -s -z` → `update-index -z --index-info`), which keeps the set of
 * tracked paths — including files that match `.gitignore` — while forcing the next
 * `git add -A` to hash their content instead of trusting size and mtime.
 */
async function clearStatCache(root: string, env: NodeJS.ProcessEnv): Promise<void> {
  const listed = await gitChecked(['ls-files', '-s', '-z'], root, env)
  if (!listed.ok || listed.stdout.length === 0) return
  await runGitWithInput(
    [...await gitNeutralisers(root, env), 'update-index', '-z', '--index-info'],
    root,
    env,
    listed.stdout,
  )
}

/**
 * Snapshot the working tree at `cwd` and report why it failed.
 *
 * The snapshot runs through a temporary index, so the repository's real index —
 * whatever the user has staged — is left exactly as it was; the temporary one is
 * seeded from it (or from HEAD) so tracked files matching `.gitignore` are still
 * part of the snapshot.
 */
export async function snapshotWorkingTree(cwd: string): Promise<SnapshotResult> {
  if (typeof cwd !== 'string' || cwd.length === 0) return { ok: false, error: 'cwd must not be empty' }
  // Run at the repository root, so a session started in a subdirectory still
  // snapshots the whole repository.
  const root = await gitRepoRoot(cwd)
  if (root === undefined) return { ok: false, error: `${cwd} is not a git work tree` }
  let dir: string
  try {
    dir = mkdtempSync(join(tmpdir(), 'dsh-tui-checkpoint-'))
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) }
  }
  try {
    const indexPath = join(dir, 'index')
    const env = gitEnv(indexPath)
    await seedTemporaryIndex(root, indexPath, env)
    const added = await gitChecked(['add', '-A'], root, env)
    if (!added.ok) return { ok: false, error: `git add -A: ${added.stderr.trim() || 'failed'}` }
    const wrote = await gitChecked(['write-tree'], root, env)
    if (!wrote.ok) return { ok: false, error: `git write-tree: ${wrote.stderr.trim() || 'failed'}` }
    const tree = wrote.stdout.trim()
    return isTreeId(tree) ? { ok: true, tree } : { ok: false, error: `git write-tree returned ${tree || 'nothing'}` }
  } finally {
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch { /* best effort */ }
  }
}

/**
 * A git tree id of the working tree at `cwd`, or `undefined` when `cwd` is not a
 * git work tree, `git` is unavailable, or the snapshot fails.
 */
export async function gitTreeSnapshot(cwd: string): Promise<string | undefined> {
  return (await snapshotWorkingTree(cwd)).tree
}

/** Read one session's checkpoints, oldest first. A missing or corrupt store is `[]`. */
export function loadCheckpoints(sessionId: string, env: NodeJS.ProcessEnv = process.env): TurnCheckpoint[] {
  try {
    const file = checkpointsPath(sessionId, env)
    if (!existsSync(file)) return []
    const parsed: unknown = JSON.parse(readFileSync(file, 'utf8'))
    if (!Array.isArray(parsed)) return []
    const out: TurnCheckpoint[] = []
    for (const entry of parsed) {
      if (entry === null || typeof entry !== 'object') continue
      const candidate = entry as Record<string, unknown>
      if (typeof candidate.turn !== 'number' || !Number.isFinite(candidate.turn)) continue
      if (typeof candidate.tree !== 'string' || candidate.tree.length === 0) continue
      const rewind = candidate.rewind !== null && typeof candidate.rewind === 'object' ? candidate.rewind as Record<string, unknown> : undefined
      out.push({
        sessionId: typeof candidate.sessionId === 'string' && candidate.sessionId.length > 0 ? candidate.sessionId : sessionId,
        turn: Math.trunc(candidate.turn),
        ...(typeof candidate.seq === 'number' && Number.isFinite(candidate.seq) ? { seq: Math.trunc(candidate.seq) } : {}),
        tree: candidate.tree,
        createdAt: typeof candidate.createdAt === 'number' && Number.isFinite(candidate.createdAt) ? candidate.createdAt : 0,
        ...(rewind !== undefined && typeof rewind.tree === 'string' && rewind.tree.length > 0
          ? {
              rewind: {
                tree: rewind.tree,
                createdAt: typeof rewind.createdAt === 'number' && Number.isFinite(rewind.createdAt) ? rewind.createdAt : 0,
              },
            }
          : {}),
      })
    }
    out.sort((left, right) => left.turn - right.turn)
    return out
  } catch {
    return []
  }
}

export interface SaveResult {
  ok: boolean
  error?: string
}

/**
 * Add a checkpoint to its session's store: a second checkpoint for the same turn
 * replaces its tree and time, the list is kept in turn order and capped at
 * {@link MAX_CHECKPOINTS_PER_SESSION} (oldest dropped). Never throws.
 *
 * A re-capture keeps what only the earlier entry knew: the `turn/end` `seq` (the
 * fork point) when the new report carries none, and any recorded pre-rewind state.
 */
export function saveCheckpoint(checkpoint: TurnCheckpoint, env: NodeJS.ProcessEnv = process.env): SaveResult {
  try {
    const all = loadCheckpoints(checkpoint.sessionId, env)
    const prior = all.find(entry => entry.turn === checkpoint.turn)
    const merged: TurnCheckpoint = {
      ...checkpoint,
      ...(checkpoint.seq === undefined && prior?.seq !== undefined ? { seq: prior.seq } : {}),
      ...(checkpoint.rewind === undefined && prior?.rewind !== undefined ? { rewind: prior.rewind } : {}),
    }
    const kept = all.filter(entry => entry.turn !== checkpoint.turn)
    kept.push(merged)
    kept.sort((left, right) => left.turn - right.turn)
    return writeStore(checkpoint.sessionId, kept.slice(-MAX_CHECKPOINTS_PER_SESSION), env)
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) }
  }
}

/**
 * Record the working tree a `/rewind` left behind on the session's checkpoint for
 * `turn` — beside its `tree`/`seq`, never replacing them.
 *
 * The entry keeps describing the state *after* `turn` (so a later `/rewind` still
 * targets it); the pre-rewind tree lives in its `rewind` field and is what
 * `/rewind 0` restores. When the turn has no checkpoint yet (a session that was
 * never captured for it) the snapshot itself becomes that turn's checkpoint.
 */
export function saveRewindState(
  sessionId: string,
  turn: number,
  tree: string,
  env: NodeJS.ProcessEnv = process.env,
  now: () => number = Date.now,
): SaveResult {
  try {
    const at = Math.trunc(turn)
    if (!isTreeId(tree) || !Number.isFinite(at) || at < 1) return { ok: false, error: 'a rewind state needs a turn and a tree id' }
    const all = loadCheckpoints(sessionId, env)
    const prior = all.find(entry => entry.turn === at)
    const rewind: RewindState = { tree, createdAt: now() }
    const kept = all.filter(entry => entry.turn !== at)
    kept.push(prior === undefined
      ? { sessionId, turn: at, tree, createdAt: rewind.createdAt, rewind }
      : { ...prior, rewind })
    kept.sort((left, right) => left.turn - right.turn)
    return writeStore(sessionId, kept.slice(-MAX_CHECKPOINTS_PER_SESSION), env)
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) }
  }
}

/** Write one session's checkpoint list (already ordered and capped) to its store. */
function writeStore(sessionId: string, kept: readonly TurnCheckpoint[], env: NodeJS.ProcessEnv): SaveResult {
  try {
    const file = checkpointsPath(sessionId, env)
    const dir = dirname(file)
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: DIR_MODE })
    writeFileSync(file, `${JSON.stringify(kept, null, 2)}\n`, { encoding: 'utf8', mode: FILE_MODE })
    // `mode` only applies on creation: tighten a file an older build (or a different
    // umask) left readable by others. Best effort — a chmod failure is not a write failure.
    try {
      if ((statSync(file).mode & 0o077) !== 0) chmodSync(file, FILE_MODE)
    } catch { /* best effort */ }
    return { ok: true }
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) }
  }
}

/**
 * Capture a turn's working-tree snapshot and record it. Returns `{ ok: false }`
 * with a reason when the directory is not a git work tree, `git` is unavailable,
 * or the store cannot be written — a turn never fails over this.
 */
export async function captureTurnCheckpoint(input: CaptureInput): Promise<CheckpointResult> {
  const sessionId = input.sessionId
  if (typeof sessionId !== 'string' || sessionId.length === 0) return { ok: false, error: 'sessionId must not be empty' }
  const turn = Math.trunc(input.turn)
  if (!Number.isFinite(turn) || turn < 1) return { ok: false, error: 'turn must be a positive integer' }
  const tree = await gitTreeSnapshot(input.cwd)
  if (tree === undefined) {
    return { ok: false, error: `${input.cwd} is not a git work tree (or git is unavailable): no snapshot taken` }
  }
  const checkpoint: TurnCheckpoint = {
    sessionId,
    turn,
    ...(typeof input.seq === 'number' && Number.isFinite(input.seq) ? { seq: Math.trunc(input.seq) } : {}),
    tree,
    createdAt: (input.now ?? Date.now)(),
  }
  const saved = saveCheckpoint(checkpoint, input.env ?? process.env)
  if (!saved.ok) return { ok: false, error: saved.error ?? 'could not write the checkpoint store' }
  return { ok: true, checkpoint }
}

/**
 * Record the working tree as the checkpoint of `turn` for a turn whose `turn/end`
 * this TUI never saw — a session opened or resumed after that turn completed.
 *
 * The tree as it stands now is the boundary *before the next turn*, so capturing
 * it makes `/rewind 1` after one more turn work: it restores what the working tree
 * looked like when the session was opened.
 *
 * A turn that already has a checkpoint is **left exactly as it is**: resuming a
 * session records whatever is on disk at that moment, which may be a rewound or
 * hand-edited tree, so overwriting the turn's own snapshot would lose the state
 * that turn actually produced (and with it the fork point). The existing entry —
 * tree, `seq` and any pre-rewind state — is returned unchanged.
 */
export async function captureBaselineCheckpoint(input: Omit<CaptureInput, 'seq'>): Promise<CheckpointResult> {
  const turn = Math.trunc(input.turn)
  const existing = Number.isFinite(turn) && turn >= 1
    ? loadCheckpoints(input.sessionId, input.env ?? process.env).find(entry => entry.turn === turn)
    : undefined
  if (existing !== undefined) return { ok: true, checkpoint: existing }
  return await captureTurnCheckpoint(input)
}

/**
 * Drop every checkpoint of `sessionId` whose turn is greater than `maxTurn`.
 *
 * `/rewind` cuts the conversation back to turn `target`; the forked child only has
 * that many turns, so checkpoints the parent held beyond it (including a baseline
 * captured while resuming the child) no longer describe anything.
 */
export function pruneCheckpoints(sessionId: string, maxTurn: number, env: NodeJS.ProcessEnv = process.env): SaveResult {
  try {
    const existing = loadCheckpoints(sessionId, env)
    const kept = existing.filter(entry => entry.turn <= maxTurn)
    if (kept.length === existing.length) return { ok: true }
    if (kept.length === 0) {
      rmSync(checkpointsPath(sessionId, env), { force: true })
      return { ok: true }
    }
    return writeStore(sessionId, kept, env)
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) }
  }
}

interface GitRun {
  ok: boolean
  stdout: string
  stderr: string
}

/**
 * Run `git` as given (no neutralising config args), keeping stdout verbatim, the
 * exit code and why it failed. Callers that touch the worktree go through
 * {@link gitChecked} instead, so repository config cannot run a command.
 */
function rawGitChecked(args: string[], cwd: string, env: NodeJS.ProcessEnv): Promise<GitRunCode> {
  return new Promise((resolve) => {
    try {
      execFile('git', ['-C', cwd, ...args], { cwd, env, timeout: GIT_TIMEOUT_MS, maxBuffer: 16 * 1024 * 1024 }, (error, stdout, stderr) => {
        const out = String(stdout ?? '')
        const err = String(stderr ?? '')
        if (error !== null) {
          const code = typeof (error as { code?: unknown }).code === 'number' ? (error as { code: number }).code : null
          resolve({ ok: false, code, stdout: out, stderr: err.length > 0 ? err : error.message })
          return
        }
        resolve({ ok: true, code: 0, stdout: out, stderr: err })
      })
    } catch (error) {
      resolve({ ok: false, code: null, stdout: '', stderr: error instanceof Error ? error.message : String(error) })
    }
  })
}

function isTreeId(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-f]{40,64}$/.test(value)
}

/**
 * The paths a git tree holds (`git ls-tree -r --full-tree --name-only`), or
 * `undefined` when the tree is unknown to the repository or git cannot read it.
 *
 * `--full-tree` makes every path relative to the repository root, so the listing is
 * the whole repository's tree even when `cwd` is a subdirectory.
 */
export async function gitTreePaths(cwd: string, tree: string): Promise<string[] | undefined> {
  if (typeof cwd !== 'string' || cwd.length === 0 || !isTreeId(tree)) return undefined
  const root = (await gitRepoRoot(cwd)) ?? cwd
  const result = await gitChecked(['ls-tree', '-r', '-z', '--full-tree', '--name-only', tree], root, gitEnv(undefined))
  if (!result.ok) return undefined
  return result.stdout.split('\0').filter(entry => entry.length > 0)
}

interface GitRunCode extends GitRun {
  code: number | null
}

/** Run `git` with `input` on stdin (for `check-ignore --stdin`), keeping the exit code. */
function runGitWithInput(args: string[], cwd: string, env: NodeJS.ProcessEnv, input: string): Promise<GitRunCode> {
  return new Promise((resolve) => {
    let child: ReturnType<typeof spawn>
    try {
      child = spawn('git', ['-C', cwd, ...args], { cwd, env, timeout: GIT_TIMEOUT_MS, stdio: ['pipe', 'pipe', 'pipe'] })
    } catch (error) {
      resolve({ ok: false, code: null, stdout: '', stderr: error instanceof Error ? error.message : String(error) })
      return
    }
    const out: Buffer[] = []
    const err: Buffer[] = []
    let settled = false
    const settle = (value: GitRunCode): void => {
      if (settled) return
      settled = true
      resolve(value)
    }
    child.stdout?.on('data', (chunk: Buffer) => out.push(chunk))
    child.stderr?.on('data', (chunk: Buffer) => err.push(chunk))
    child.on('error', (error: Error) => settle({ ok: false, code: null, stdout: '', stderr: error.message }))
    child.on('close', (code: number | null) => {
      settle({
        ok: code === 0,
        code,
        stdout: Buffer.concat(out).toString('utf8'),
        stderr: Buffer.concat(err).toString('utf8'),
      })
    })
    child.stdin?.on('error', () => { /* the child exited before reading stdin */ })
    child.stdin?.end(input)
  })
}

/**
 * Which of `relPaths` the repository's ignore rules ignore, asked of git at the
 * repository root (`git check-ignore -z --stdin`).
 *
 * Index-aware (no `--no-index`), so a tracked file that a `.gitignore` pattern also
 * matches is not reported as ignored. Resolves `undefined` when git cannot answer
 * (no repository, git missing, timed out) — the caller then deletes nothing rather
 * than guess, because a wrong guess removes a file the user still needs.
 */
async function gitCheckIgnored(root: string, relPaths: readonly string[]): Promise<Set<string> | undefined> {
  if (relPaths.length === 0) return new Set<string>()
  const env = gitEnv(undefined)
  const run = await runGitWithInput(
    [...await gitNeutralisers(root, env), 'check-ignore', '-z', '--stdin'],
    root,
    env,
    `${relPaths.join('\0')}\0`,
  )
  // `check-ignore` exits 1 when nothing matched — that is an answer, not a failure.
  if (run.code !== 0 && run.code !== 1) return undefined
  const ignored = new Set<string>()
  for (const entry of run.stdout.split('\0')) if (entry.length > 0) ignored.add(entry)
  return ignored
}

export interface RestoreOptions {
  /**
   * The tree the working tree had before the restore (the pre-rewind snapshot).
   * Files it held that the target tree lacks are removed — the files a later turn
   * created — unless the target's own `.gitignore` ignores them (asked of
   * `git check-ignore` once the target's ignore files are checked out). Everything
   * neither snapshot holds (build output such as `node_modules`) is left alone.
   */
  currentTree?: string
}

export interface RestoreResult {
  ok: boolean
  /** Files written from the target tree. */
  restored: number
  /** Files removed because the pre-restore snapshot had them and the target does not. */
  removed: number
  error?: string
}

/**
 * Put the working tree at `cwd` back into the state `tree` records.
 *
 * Everything happens at the **repository root** (`git rev-parse --show-toplevel`), so
 * a session whose working directory is a subdirectory still restores the whole
 * repository: the target's files are listed with `--full-tree`, checked out with
 * `checkout-index -a -f`, and the removals below resolve against the same root.
 *
 * The files of `tree` are checked out through a **temporary git index**
 * (`GIT_INDEX_FILE`), so the repository's own index — whatever the user has staged —
 * is left exactly as it was. Files that only `options.currentTree` holds are removed
 * — the files a later turn created — except those the target's own `.gitignore`
 * ignores (asked of `git check-ignore` once the target's ignore files are on disk),
 * and anything neither tree knows about (build output, `node_modules`) is untouched.
 * Best-effort like the capture: failures come back as `{ ok: false, error }`, never
 * as an exception.
 */
export async function restoreGitTree(cwd: string, tree: string, options: RestoreOptions = {}): Promise<RestoreResult> {
  const fail = (error: string): RestoreResult => ({ ok: false, restored: 0, removed: 0, error })
  if (typeof cwd !== 'string' || cwd.length === 0) return fail('cwd must not be empty')
  if (!isTreeId(tree)) return fail(`not a git tree id: ${String(tree)}`)
  const root = await gitRepoRoot(cwd)
  if (root === undefined) return fail(`${cwd} is not a git work tree`)
  const target = await gitTreePaths(root, tree)
  if (target === undefined) return fail(`git tree ${tree} is not in this repository`)

  let dir: string
  try {
    dir = mkdtempSync(join(tmpdir(), 'dsh-tui-restore-'))
  } catch (error) {
    return fail(error instanceof Error ? error.message : String(error))
  }
  try {
    const env = gitEnv(join(dir, 'index'))
    const read = await gitChecked(['read-tree', tree], root, env)
    if (!read.ok) return fail(`git read-tree ${tree}: ${read.stderr.trim() || 'failed'}`)
    const checkout = await gitChecked(['checkout-index', '-a', '-f'], root, env)
    if (!checkout.ok) return fail(`git checkout-index: ${checkout.stderr.trim() || 'failed'}`)
  } finally {
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch { /* best effort */ }
  }

  let removed = 0
  const current = options.currentTree === undefined ? undefined : await gitTreePaths(root, options.currentTree)
  if (current !== undefined) {
    const keep = new Set(target)
    const candidates = current.filter(rel => !keep.has(rel))
    // The target's `.gitignore` files are on disk now (just checked out), so git can
    // say which of these paths the target itself would ignore: a file a later turn
    // stopped ignoring was never part of the target's change set and must survive.
    const ignored = await gitCheckIgnored(root, candidates)
    // When git cannot answer, delete nothing rather than guess: leaving a file behind
    // is recoverable, removing one the user still needs may not be.
    if (ignored !== undefined) {
      for (const rel of candidates) {
        if (ignored.has(rel)) continue
        const absolute = resolve(root, rel)
        const within = relative(root, absolute)
        if (within.length === 0 || within.startsWith('..')) continue
        if (!existsSync(absolute)) continue
        try {
          rmSync(absolute, { force: true })
          removed += 1
        } catch { /* best effort: a file we cannot remove is left in place */ continue }
        // Prune directories the removal emptied, stopping at the repository root.
        let parent = dirname(absolute)
        while (parent !== root && parent.startsWith(root) && existsSync(parent)) {
          try {
            if (readdirSync(parent).length > 0) break
            rmSync(parent, { recursive: false, force: true })
          } catch { break }
          parent = dirname(parent)
        }
      }
    }
  }
  return { ok: true, restored: target.length, removed }
}
