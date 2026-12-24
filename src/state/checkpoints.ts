import { execFile } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

/**
 * Per-turn rewind checkpoints.
 *
 * `/rewind [n]` has to restore two things: the conversation (the session log, cut
 * back to before turn N — the bridge's `session/fork` does that half) and the
 * working tree (what this module captures). A checkpoint is therefore a git tree
 * id of the repository at the moment a turn finished, keyed by the session and the
 * turn it ended.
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
 * A git tree id of the working tree at `cwd`, or `undefined` when `cwd` is not a
 * git work tree, `git` is unavailable, or the snapshot fails.
 *
 * The snapshot runs through a temporary index, so the repository's real index —
 * whatever the user has staged — is left exactly as it was.
 */
export async function gitTreeSnapshot(cwd: string): Promise<string | undefined> {
  if (typeof cwd !== 'string' || cwd.length === 0) return undefined
  const inside = await runGit(['rev-parse', '--is-inside-work-tree'], cwd, gitEnv(undefined))
  if (inside !== 'true') return undefined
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
    const kept = existing.slice(-MAX_CHECKPOINTS_PER_SESSION)
    const file = checkpointsPath(checkpoint.sessionId, env)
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
