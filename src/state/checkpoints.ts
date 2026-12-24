import { execFile } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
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
const GIT_ENV_KEYS = ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR', 'GIT_OBJECT_DIRECTORY']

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

/** A clean environment for `git`: no inherited repository or index, plus our index. */
function gitEnv(indexPath: string | undefined): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env }
  for (const key of GIT_ENV_KEYS) delete env[key]
  if (indexPath !== undefined) env.GIT_INDEX_FILE = indexPath
  return env
}

function runGit(args: string[], cwd: string, env: NodeJS.ProcessEnv): Promise<string | undefined> {
  return new Promise((resolve) => {
    try {
      execFile('git', ['-C', cwd, ...args], { cwd, env, timeout: GIT_TIMEOUT_MS, maxBuffer: 4 * 1024 * 1024 }, (error, stdout) => {
        if (error !== null) {
          resolve(undefined)
          return
        }
        resolve(String(stdout).trim())
      })
    } catch {
      resolve(undefined)
    }
  })
}

/**
 * Whether `cwd` is inside a git work tree — the check `/rewind` needs to tell
 * "this directory has no checkpoints because it is not a repository" apart from
 * "this turn was never captured".
 */
export async function isGitWorkTree(cwd: string): Promise<boolean> {
  if (typeof cwd !== 'string' || cwd.length === 0) return false
  const inside = await runGit(['rev-parse', '--is-inside-work-tree'], cwd, gitEnv(undefined))
  return inside === 'true'
}

/**
 * A git tree id of the working tree at `cwd`, or `undefined` when `cwd` is not a
 * git work tree, `git` is unavailable, or the snapshot fails.
 *
 * The snapshot runs through a temporary index, so the repository's real index —
 * whatever the user has staged — is left exactly as it was.
 */
export async function gitTreeSnapshot(cwd: string): Promise<string | undefined> {
  if (typeof cwd !== 'string' || cwd.length === 0) return undefined
  if (!(await isGitWorkTree(cwd))) return undefined
  let dir: string
  try {
    dir = mkdtempSync(join(tmpdir(), 'dsh-tui-checkpoint-'))
  } catch {
    return undefined
  }
  try {
    const env = gitEnv(join(dir, 'index'))
    const added = await runGit(['add', '-A'], cwd, env)
    if (added === undefined) return undefined
    const tree = await runGit(['write-tree'], cwd, env)
    return tree !== undefined && /^[0-9a-f]{40,64}$/.test(tree) ? tree : undefined
  } finally {
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch { /* best effort */ }
  }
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
      out.push({
        sessionId: typeof candidate.sessionId === 'string' && candidate.sessionId.length > 0 ? candidate.sessionId : sessionId,
        turn: Math.trunc(candidate.turn),
        ...(typeof candidate.seq === 'number' && Number.isFinite(candidate.seq) ? { seq: Math.trunc(candidate.seq) } : {}),
        tree: candidate.tree,
        createdAt: typeof candidate.createdAt === 'number' && Number.isFinite(candidate.createdAt) ? candidate.createdAt : 0,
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
 * replaces the first, the list is kept in turn order and capped at
 * {@link MAX_CHECKPOINTS_PER_SESSION} (oldest dropped). Never throws.
 */
export function saveCheckpoint(checkpoint: TurnCheckpoint, env: NodeJS.ProcessEnv = process.env): SaveResult {
  try {
    const existing = loadCheckpoints(checkpoint.sessionId, env).filter(entry => entry.turn !== checkpoint.turn)
    existing.push(checkpoint)
    existing.sort((left, right) => left.turn - right.turn)
    return writeStore(checkpoint.sessionId, existing.slice(-MAX_CHECKPOINTS_PER_SESSION), env)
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
 * looked like when the session was opened. An existing checkpoint for the same
 * turn keeps its `seq` (the `turn/end` event it names is still that turn's), so a
 * baseline refresh never loses the fork point.
 */
export async function captureBaselineCheckpoint(input: Omit<CaptureInput, 'seq'>): Promise<CheckpointResult> {
  const turn = Math.trunc(input.turn)
  const existing = Number.isFinite(turn) && turn >= 1
    ? loadCheckpoints(input.sessionId, input.env ?? process.env).find(entry => entry.turn === turn)
    : undefined
  return await captureTurnCheckpoint({
    ...input,
    ...(existing?.seq === undefined ? {} : { seq: existing.seq }),
  })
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

/** Like {@link runGit}, but keeps stdout verbatim and reports why it failed. */
function runGitChecked(args: string[], cwd: string, env: NodeJS.ProcessEnv): Promise<GitRun> {
  return new Promise((resolve) => {
    try {
      execFile('git', ['-C', cwd, ...args], { cwd, env, timeout: GIT_TIMEOUT_MS, maxBuffer: 16 * 1024 * 1024 }, (error, stdout, stderr) => {
        const out = String(stdout ?? '')
        const err = String(stderr ?? '')
        if (error !== null) {
          resolve({ ok: false, stdout: out, stderr: err.length > 0 ? err : error.message })
          return
        }
        resolve({ ok: true, stdout: out, stderr: err })
      })
    } catch (error) {
      resolve({ ok: false, stdout: '', stderr: error instanceof Error ? error.message : String(error) })
    }
  })
}

function isTreeId(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-f]{40,64}$/.test(value)
}

/**
 * The paths a git tree holds (`git ls-tree -r --name-only`), or `undefined` when the
 * tree is unknown to the repository or git cannot read it.
 */
export async function gitTreePaths(cwd: string, tree: string): Promise<string[] | undefined> {
  if (typeof cwd !== 'string' || cwd.length === 0 || !isTreeId(tree)) return undefined
  const result = await runGitChecked(['ls-tree', '-r', '-z', '--name-only', tree], cwd, gitEnv(undefined))
  if (!result.ok) return undefined
  return result.stdout.split('\0').filter(entry => entry.length > 0)
}

export interface RestoreOptions {
  /**
   * The tree the working directory had before the restore (the pre-rewind snapshot).
   * Files it held that the target tree lacks are removed from the working tree —
   * the files a later turn created. Everything neither snapshot holds (gitignored
   * output such as `node_modules`) is left alone.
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
 * The files of `tree` are checked out through a **temporary git index**
 * (`GIT_INDEX_FILE`), so the repository's own index — whatever the user has staged —
 * is left exactly as it was. Files that only `options.currentTree` holds are
 * removed, and anything neither tree knows about (gitignored build output,
 * `node_modules`) is untouched. Best-effort like the capture: failures come back as
 * `{ ok: false, error }`, never as an exception.
 */
export async function restoreGitTree(cwd: string, tree: string, options: RestoreOptions = {}): Promise<RestoreResult> {
  const fail = (error: string): RestoreResult => ({ ok: false, restored: 0, removed: 0, error })
  if (typeof cwd !== 'string' || cwd.length === 0) return fail('cwd must not be empty')
  if (!isTreeId(tree)) return fail(`not a git tree id: ${String(tree)}`)
  const inside = await runGitChecked(['rev-parse', '--is-inside-work-tree'], cwd, gitEnv(undefined))
  if (!inside.ok || inside.stdout.trim() !== 'true') return fail(`${cwd} is not a git work tree`)
  const target = await gitTreePaths(cwd, tree)
  if (target === undefined) return fail(`git tree ${tree} is not in this repository`)

  let dir: string
  try {
    dir = mkdtempSync(join(tmpdir(), 'dsh-tui-restore-'))
  } catch (error) {
    return fail(error instanceof Error ? error.message : String(error))
  }
  try {
    const env = gitEnv(join(dir, 'index'))
    const read = await runGitChecked(['read-tree', tree], cwd, env)
    if (!read.ok) return fail(`git read-tree ${tree}: ${read.stderr.trim() || 'failed'}`)
    const checkout = await runGitChecked(['checkout-index', '-a', '-f'], cwd, env)
    if (!checkout.ok) return fail(`git checkout-index: ${checkout.stderr.trim() || 'failed'}`)
  } finally {
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch { /* best effort */ }
  }

  let removed = 0
  const current = options.currentTree === undefined ? undefined : await gitTreePaths(cwd, options.currentTree)
  if (current !== undefined) {
    const keep = new Set(target)
    const root = resolve(cwd)
    for (const rel of current) {
      if (keep.has(rel)) continue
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
  return { ok: true, restored: target.length, removed }
}
