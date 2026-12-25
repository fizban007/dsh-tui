import { execFile, spawn, spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { chmodSync, closeSync, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, rmdirSync, statSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'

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
 * tree id stays resolvable for a later restore — as long as a ref holds it: every stored
 * tree (and undo tree, and staged `/rewind` marker tree) is pinned under
 * `refs/dsh-tui/checkpoints/<safeSessionId>/<key>` (see {@link pinCheckpointTree}) so
 * `git gc` cannot prune it, and the pin is released when the entry leaves the store.
 *
 * Both halves run at the **repository root** (`git rev-parse --show-toplevel`), so a
 * session whose working directory is a subdirectory still snapshots and restores the
 * whole repository rather than only that subdirectory. A restore removes the files a
 * later turn created except those the target's own `.gitignore` ignores (asked of
 * `git check-ignore` after the target's ignore files are checked out) — and except the
 * ones its `.git/info/exclude` ignored at that turn, whose patterns travel with the
 * checkpoint because that file lives in no tree (audit S10).
 *
 * Neither half runs a repository-configured command: every git call runs through the
 * shared neutraliser exported below, which sets `core.fsmonitor=false`,
 * `diff.external=`, `core.pager=cat` and nulls every configured
 * `filter.<driver>.(clean|smudge|process|required)` and
 * `diff.<driver>.(textconv|command)` through `GIT_CONFIG_COUNT`/`GIT_CONFIG_KEY_<n>`/
 * `GIT_CONFIG_VALUE_<n>` (not `-c`, because `-c` splits at the first `=` and a driver
 * named `a=b` would escape it), and whose environment drops `GIT_CONFIG*`,
 * `GIT_ALTERNATE_OBJECT_DIRECTORIES` and `GIT_EXTERNAL_DIFF` and sets
 * `GIT_NO_LAZY_FETCH=1` / `GIT_TERMINAL_PROMPT=0` / `GIT_NO_REPLACE_OBJECTS=1` (so a
 * partial clone cannot fetch, and run its promisor remote's `uploadpack`, during a
 * restore, and a `refs/replace/*` graft the agent wrote cannot swap the tree being
 * restored for a different one) — so a repository config or `.gitattributes` the agent
 * wrote cannot run a hook or filter on every snapshot with no approval.
 *
 * The store is a JSON file per session, written **atomically** as a versioned envelope
 * (`{ "version": 2, "entries": [...] }`; a bare array from an older build still reads and
 * upgrades on its next write — audit B20): every read-modify-write takes a lock file
 * (`<store>.lock`, naming `{ pid, createdAt, token }`, broken only while a reaper guard
 * proves it is still stale and released only by the writer that holds its token, and
 * waited for asynchronously by the background capture — audit S19 and its stale-break
 * race fix), reads, writes a temporary file in the same directory and renames it over the
 * store, so a reader never sees a half-written
 * file and two writers (two TUI processes, or a capture racing a rewind's carry-over)
 * cannot wipe each other's entries. A store that cannot be parsed is moved aside to
 * `<store>.bak` before the first write that replaces it, so the unreadable contents are
 * kept rather than overwritten; a store written by a newer build is left untouched and
 * every writer refuses instead.
 *
 * A `/rewind` that is still owed a working-tree restore is recorded in its own `0600`
 * sidecar (`<session>.pending-rewind.json`, written atomically under the same store lock):
 * staged after the fork and before the restore, cleared once the rewind is done with it. A
 * rewind cut short by a crash therefore leaves the marker on disk for the next session
 * that opens the child to finish the restore — or to say that it was not finished, rather
 * than pretending the tree came back. The sidecar is separate from the checkpoint store on
 * purpose: a build that predates the marker writes `{ "version": 2, "entries": [...] }`
 * over `<session>.json` without knowing the field exists, and an inline marker would be
 * dropped by that ordinary save. A marker written inside the store envelope by an earlier
 * build still reads, and every store writer carries it through.
 *
 * Two reasons a turn has *no* checkpoint are not checkpoints, so they live in a
 * sidecar beside the store (`<session>.meta.json`, written under the same lock and
 * only while it has something to say): the highest turn the 50-turn cap dropped, and
 * the turns whose capture failed. `/rewind` reads both to name the real reason — the
 * cap, a failed capture, a turn from before this TUI session, or a directory that is
 * not a git work tree — instead of guessing (audit B15). A failure recorded in this
 * process is also kept in memory, because the case that makes a capture fail (an
 * unwritable state directory) is the one where the sidecar cannot be written either.
 *
 * A directory that is not a git work tree is **not** a capture failure: there is
 * nothing to snapshot there, so `captureTurnCheckpoint` reports `{ ok: false, skipped:
 * true }` and records nothing — no sidecar, no notice — and `/rewind` adapts by
 * rewinding the conversation alone. Real failures inside a work tree (a failing git,
 * an unwritable store, a corrupt index) keep the full treatment below.
 *
 * A capture runs in the background and is **cancellable** (audit S13): the controller
 * passes an `AbortSignal`, so closing the session or switching to another one kills
 * the `git` child that is running instead of leaving it behind, and the capture
 * reports `aborted` rather than a tree. A capture that failed, timed out or was
 * cancelled is a turn with no rewind point, so the TUI shows it once as a warn notice
 * instead of leaving it silent — and the failure is recorded, so `/rewind` names it.
 *
 * Everything here is best-effort: a directory that is not a git work tree, a
 * missing `git`, an unwritable state directory or a corrupt store file yield a
 * result object instead of throwing, because a turn must never fail over a
 * checkpoint.
 *
 * Every `error` string here is **one line** (audit B25): git prints a single failure
 * in as many lines as it likes, and those strings end up inside a transcript notice
 * or a `/rewind` refusal, so {@link gitDetail} keeps the first non-empty line, its
 * whitespace collapsed and its length capped.
 */

/** Directory mode for the checkpoint folder (owner only). */
const DIR_MODE = 0o700
/** File mode for a session's checkpoint store: tree ids and turn numbers are private. */
const FILE_MODE = 0o600
/**
 * The store file's format version (audit B20).
 *
 * The store used to be a bare JSON array. A versioned envelope lets a newer build
 * change the shape without an older one silently dropping what it does not understand:
 * a store whose `version` is above this constant is left completely alone (never read
 * as empty-and-overwritten, never moved to `.bak`) and writers refuse instead.
 */
export const CHECKPOINT_STORE_VERSION = 2
/** Checkpoints kept per session; older ones are dropped. */
export const MAX_CHECKPOINTS_PER_SESSION = 50
/** How long one `git` invocation may take before the capture is abandoned. */
const GIT_TIMEOUT_MS = 15_000
/**
 * Output cap for a `git ls-tree` path listing (256 MiB).
 *
 * The default cap for a git call is far smaller, and an `ls-tree` on a large
 * repository can outgrow it: that used to read as "the tree is not in this
 * repository", which sent the user looking for a missing object instead of a
 * listing that did not fit. Listings get this cap and report an overflow as such.
 */
export const GIT_LISTING_MAX_BYTES = 256 * 1024 * 1024
/**
 * Cap on the `<git-dir>/info/exclude` patterns kept with a checkpoint (64 KiB). The file
 * is the repository's local ignore list — usually a handful of lines — and a checkpoint
 * stores it beside the tree so a restore can honour it (audit S10).
 */
export const INFO_EXCLUDE_MAX_BYTES = 64 * 1024
/**
 * What a capture reports when its caller's signal aborted it — a session that closed
 * or was replaced while the snapshot was still running (audit S13).
 */
const ABORTED_CAPTURE = 'the capture was aborted before it finished'

/** Whether a signal has already fired (read through a call so callers can re-check). */
function isAborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true
}

/** Whether a child-process error is our `AbortSignal` firing rather than a git failure. */
function isAbortError(error: unknown): boolean {
  if (error === null || typeof error !== 'object') return false
  const candidate = error as { name?: unknown; code?: unknown }
  return candidate.name === 'AbortError' || candidate.code === 'ABORT_ERR'
}

/**
 * One directory path in the form the store compares by: the real path when it exists,
 * the resolved path otherwise.
 *
 * Git reports the real path (`git rev-parse --show-toplevel` resolves symlinks), so a
 * checkout reached through a symlink has two spellings. Canonicalizing both sides is
 * what lets a checkpoint record which work tree it belongs to and a restore refuse a
 * tree captured in a *different* worktree of the same repository.
 */
function canonicalRoot(value: string): string {
  const resolved = resolve(value)
  try {
    return realpathSync(resolved)
  } catch {
    return resolved
  }
}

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
   * The work tree (canonical repository root) this tree was captured in.
   *
   * Worktrees of one repository share the object store, so the same tree id resolves in
   * every one of them — restoring a checkpoint captured in worktree A inside worktree B
   * would silently overwrite B's files. Recording the root lets `restoreGitTree` refuse
   * that (`options.expectedRepoRoot`). Absent on entries written by older builds.
   */
  repoRoot?: string
  /**
   * The repository's own exclude patterns (`<git-dir>/info/exclude`, non-empty non-comment
   * lines) as they stood when this tree was captured (audit S10).
   *
   * `.git/info/exclude` is in no tree — neither the snapshot nor a restore checks it out —
   * so a file it ignored at this turn can be un-ignored by a later turn, land in that
   * turn's snapshot, and then be deleted by a restore back to this one (the target's
   * on-disk rules no longer ignore it). Remembering the turn's own patterns lets the
   * restore treat what it ignored as ignored too. Absent on entries written by older builds.
   */
  infoExclude?: string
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
  /** The work tree this pre-rewind tree was captured in (see {@link TurnCheckpoint.repoRoot}). */
  repoRoot?: string
  /** The exclude patterns in force for this tree (see {@link TurnCheckpoint.infoExclude}). */
  infoExclude?: string
}

/**
 * A `/rewind` that was staged but not yet committed: the child session whose working tree
 * still has to be restored, and the trees needed to finish the job.
 *
 * A rewind has to move two things — the conversation (the fork the bridge performs) and
 * the working tree (a git restore) — and the process can die between them. The marker is
 * written into the child's store *before* the restore runs and cleared only once the
 * restore reported success, so the next session that opens the child knows a restore is
 * owed: it can either finish it or say plainly that the tree was not restored. It is a
 * diagnostic record, never a licence to restore somewhere else — `repoRoot` is verified
 * against the live work tree before anything is touched.
 */
export interface PendingRewindRecord {
  /** The session the rewind started from. */
  fromSessionId: string
  /** The forked child the rewind is entering; its store carries this marker. */
  childSessionId: string
  /** The turn the conversation (and the tree) is being rewound to. */
  targetTurn: number
  /** Git tree id of the target turn's checkpoint — what the restore checks out. */
  tree: string
  /** Git tree id of the working tree as it stood just before the rewind (the recovery point). */
  currentTree: string
  /** The work tree both trees belong to; checked against the live one before a restore. */
  repoRoot: string
  /** The target turn's `.git/info/exclude` patterns, when the checkpoint recorded them. */
  infoExclude?: string
  /** Wall-clock staging time, ms since the epoch. */
  createdAt: number
}

/**
 * A git object id: 40 hex (SHA-1) to 64 hex (SHA-256), either case.
 *
 * Case-insensitive on purpose: a marker is data written by an earlier build and read back
 * by a later one, and git itself accepts either spelling — a marker is never fed to git
 * without a `rev-parse` first, so accepting the uppercase form loses nothing.
 */
const PENDING_REWIND_OID = /^[0-9a-f]{40,64}$/i

/** Whether `value` is a well-formed git object id for a staged rewind marker. */
function isPendingRewindOid(value: unknown): value is string {
  return typeof value === 'string' && PENDING_REWIND_OID.test(value)
}

/**
 * Read a staged rewind marker back out of a store, validating every field it acts on.
 *
 * `undefined` for anything malformed (or missing): the marker drives a git restore, so a
 * corrupt one — a non-hex tree id, an empty repository root, a turn below 1 — must be
 * dropped rather than repaired into a restore nobody asked for. The store's own entries
 * are unaffected: a bad marker costs only the marker.
 */
function parsePendingRewind(parsed: unknown): PendingRewindRecord | undefined {
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined
  const record = parsed as Record<string, unknown>
  const { fromSessionId, childSessionId, targetTurn, tree, currentTree, repoRoot, createdAt, infoExclude } = record
  if (typeof fromSessionId !== 'string' || fromSessionId.length === 0) return undefined
  if (typeof childSessionId !== 'string' || childSessionId.length === 0) return undefined
  // The turn is never rounded: a fractional or unsafe value is not a turn a restore can
  // be aimed at, so the marker is dropped rather than repaired into a different turn.
  if (typeof targetTurn !== 'number' || !Number.isSafeInteger(targetTurn) || targetTurn < 1) return undefined
  const turn = targetTurn
  if (!isPendingRewindOid(tree) || !isPendingRewindOid(currentTree)) return undefined
  if (typeof repoRoot !== 'string' || repoRoot.length === 0) return undefined
  if (typeof createdAt !== 'number' || !Number.isFinite(createdAt)) return undefined
  if (infoExclude !== undefined && typeof infoExclude !== 'string') return undefined
  return {
    fromSessionId,
    childSessionId,
    targetTurn: turn,
    tree,
    currentTree,
    repoRoot,
    ...(typeof infoExclude === 'string' && infoExclude.length > 0 ? { infoExclude } : {}),
    createdAt,
  }
}

/** Version of the `pendingRewind` sidecar envelope; a newer one reads as no marker. */
const PENDING_REWIND_SIDECAR_VERSION = 1

/**
 * The sidecar holding a staged `/rewind` marker: `<session>.pending-rewind.json`.
 *
 * Separate from `<session>.json` so no checkpoint writer can drop the marker, and named
 * after the store the way {@link checkpointMetaPath} names the capture-failure sidecar.
 */
export function pendingRewindPath(sessionId: string, env: NodeJS.ProcessEnv = process.env): string {
  const file = checkpointsPath(sessionId, env)
  return file.endsWith('.json')
    ? `${file.slice(0, -'.json'.length)}.pending-rewind.json`
    : `${file}.pending-rewind.json`
}

/**
 * Read the staged-rewind sidecar: `undefined` when it is missing, unreadable, from a newer
 * build, or carries a record that fails validation.
 */
function readPendingRewindSidecar(sessionId: string, env: NodeJS.ProcessEnv): PendingRewindRecord | undefined {
  let text: string
  try {
    text = readFileSync(pendingRewindPath(sessionId, env), 'utf8')
  } catch {
    return undefined
  }
  try {
    const parsed = JSON.parse(text)
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined
    const envelope = parsed as { version?: unknown; pendingRewind?: unknown }
    if (envelope.version !== undefined) {
      if (typeof envelope.version !== 'number' || !Number.isFinite(envelope.version)) return undefined
      if (Math.trunc(envelope.version) > PENDING_REWIND_SIDECAR_VERSION) return undefined
    }
    return parsePendingRewind(envelope.pendingRewind)
  } catch {
    return undefined
  }
}

/** Write the staged-rewind sidecar atomically at `0600`; never throws. */
function writePendingRewindSidecar(sessionId: string, env: NodeJS.ProcessEnv, record: PendingRewindRecord): SaveResult {
  try {
    writeAtomic(
      pendingRewindPath(sessionId, env),
      `${JSON.stringify({ version: PENDING_REWIND_SIDECAR_VERSION, pendingRewind: record }, null, 2)}\n`,
    )
    return { ok: true }
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) }
  }
}

/**
 * A capture that failed, recorded so `/rewind` can say why a turn has no checkpoint
 * instead of blaming the day the TUI session started (audit B15).
 */
export interface CaptureFailure {
  /** Turn whose capture failed. */
  turn: number
  /** Why it failed — the error the snapshot or the store reported. */
  error: string
  /** Wall-clock time of the failed attempt, ms since the epoch. */
  at: number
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
  /**
   * Abort a capture in flight: the running `git` child is killed and the capture
   * reports `aborted` instead of a tree. A capture runs in the background, so a
   * session that closes or is replaced does not leave git running behind it.
   */
  signal?: AbortSignal
}

export interface CheckpointResult {
  ok: boolean
  /** The checkpoint that was recorded, when capture and persistence succeeded. */
  checkpoint?: TurnCheckpoint
  error?: string
  /** The caller's signal aborted the capture before it finished (not a failure). */
  aborted?: boolean
  /**
   * The directory is not a git work tree, so no checkpoint is taken there at all: a
   * deliberate silent skip, not a failure. Nothing is recorded (no sidecar, no notice)
   * and `/rewind` adapts by rewinding the conversation alone.
   */
  skipped?: boolean
}

/**
 * `$XDG_STATE_HOME` when it names a real directory (non-empty AND absolute), else the
 * XDG default `$HOME/.local/state`: an exported-but-empty `XDG_STATE_HOME=` would
 * otherwise put checkpoints in a relative `dsh-tui/` inside the working directory.
 *
 * Kept inline (like the rest of this module's helpers) rather than imported from
 * `./paths.js`: `test/checkpoints.test.ts` spawns children that import this file directly
 * through Node's type stripping, which cannot resolve `.js` → `.ts` relative imports.
 */
function stateBase(env: NodeJS.ProcessEnv): string {
  const xdg = env.XDG_STATE_HOME
  if (typeof xdg === 'string' && xdg.length > 0 && isAbsolute(xdg)) return xdg
  const home = typeof env.HOME === 'string' && env.HOME.length > 0 ? env.HOME : homedir()
  return join(home, '.local', 'state')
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

/**
 * The sidecar that remembers what the checkpoint list cannot: turns the 50-turn cap
 * dropped, and captures that failed.
 *
 * `$XDG_STATE_HOME/dsh-tui/checkpoints/<session>.meta.json`. It only exists while it
 * has something to say — a session whose captures all succeeded never gets one, so
 * the checkpoint directory stays exactly the store files.
 */
export function checkpointMetaPath(sessionId: string, env: NodeJS.ProcessEnv = process.env): string {
  const file = checkpointsPath(sessionId, env)
  return file.endsWith('.json') ? `${file.slice(0, -'.json'.length)}.meta.json` : `${file}.meta.json`
}

interface StoreMeta {
  /** Highest turn ever dropped by the per-session checkpoint cap. */
  droppedThrough?: number
  /** Captures that failed and have not succeeded since. */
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

/** Read the sidecar; a missing or unreadable file says nothing (it is only a hint). */
function readMeta(sessionId: string, env: NodeJS.ProcessEnv): StoreMeta {
  let text: string
  try {
    text = readFileSync(checkpointMetaPath(sessionId, env), 'utf8')
  } catch {
    return { failures: [] }
  }
  try {
    return parseMeta(JSON.parse(text))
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

/**
 * Write the sidecar atomically (temporary file, then rename), or remove it once it has
 * nothing left to record. Best effort: a failure here only costs the explanation, and
 * this process still holds its own records in memory.
 */
function writeMeta(sessionId: string, env: NodeJS.ProcessEnv, meta: StoreMeta): void {
  const file = checkpointMetaPath(sessionId, env)
  try {
    if (meta.droppedThrough === undefined && meta.failures.length === 0) {
      rmSync(file, { force: true })
      return
    }
    const payload: Record<string, unknown> = { version: 1 }
    if (meta.droppedThrough !== undefined) payload.droppedThrough = meta.droppedThrough
    if (meta.failures.length > 0) payload.failures = meta.failures
    writeAtomic(file, `${JSON.stringify(payload, null, 2)}\n`)
  } catch { /* a missing reason is better than a broken rewind */ }
}

/**
 * Captures that failed in this process, keyed by session then turn.
 *
 * The sidecar keeps a failure for a later run, but it cannot be written when the state
 * directory itself is unwritable — the very case that makes a capture fail — so the
 * same record is kept in memory for the rest of this process.
 */
const memoryFailures = new Map<string, Map<number, CaptureFailure>>()

function rememberFailure(sessionId: string, failure: CaptureFailure): void {
  let perSession = memoryFailures.get(sessionId)
  if (perSession === undefined) {
    perSession = new Map()
    memoryFailures.set(sessionId, perSession)
  }
  perSession.set(failure.turn, failure)
}

function forgetFailure(sessionId: string, turn: number): void {
  const perSession = memoryFailures.get(sessionId)
  if (perSession === undefined) return
  perSession.delete(turn)
  if (perSession.size === 0) memoryFailures.delete(sessionId)
}

/** Drop this process's failure records for every turn past `maxTurn` (a rewind's cut). */
function forgetFailuresAbove(sessionId: string, maxTurn: number): void {
  const perSession = memoryFailures.get(sessionId)
  if (perSession === undefined) return
  for (const turn of [...perSession.keys()]) {
    if (turn > maxTurn) perSession.delete(turn)
  }
  if (perSession.size === 0) memoryFailures.delete(sessionId)
}

/** Drop the in-memory capture-failure records (tests; a fresh process starts empty). */
export function resetCaptureFailures(): void {
  memoryFailures.clear()
}

/**
 * Record that a turn's capture failed, so a later `/rewind` can name the reason instead
 * of blaming the TUI session's start. Never throws.
 */
function failureRecord(sessionId: string, turn: number, error: string, now: () => number): CaptureFailure | undefined {
  if (typeof sessionId !== 'string' || sessionId.length === 0) return undefined
  const at = Math.trunc(turn)
  if (!Number.isFinite(at) || at < 1) return undefined
  return { turn: at, error: error.length > 0 ? error : 'unknown error', at: now() }
}

/** Persist one failure into the sidecar; the store lock is already held. */
function writeFailure(sessionId: string, failure: CaptureFailure, env: NodeJS.ProcessEnv): void {
  const meta = readMeta(sessionId, env)
  const existing = meta.failures.find(entry => entry.turn === failure.turn)
  // The same failure again (a session in a directory that never becomes a git work
  // tree) says nothing new: keep the first record rather than rewriting the file.
  if (existing !== undefined && existing.error === failure.error) return
  const failures = meta.failures.filter(entry => entry.turn !== failure.turn)
  failures.push(failure)
  failures.sort((left, right) => left.turn - right.turn)
  writeMeta(sessionId, env, { ...meta, failures })
}

export function recordCaptureFailure(
  sessionId: string,
  turn: number,
  error: string,
  env: NodeJS.ProcessEnv = process.env,
  now: () => number = Date.now,
): void {
  const failure = failureRecord(sessionId, turn, error, now)
  if (failure === undefined) return
  rememberFailure(sessionId, failure)
  try {
    withStoreLock(sessionId, env, () => { writeFailure(sessionId, failure, env) })
  } catch { /* the in-memory record still names it */ }
}

/**
 * The same record, written without blocking the event loop (audit S19): the capture that
 * failed ran in the background, so its failure record yields on a held lock instead of
 * freezing the UI. Never throws, like the synchronous form.
 */
async function recordCaptureFailureAsync(
  sessionId: string,
  turn: number,
  error: string,
  env: NodeJS.ProcessEnv,
  now: () => number,
): Promise<void> {
  const failure = failureRecord(sessionId, turn, error, now)
  if (failure === undefined) return
  rememberFailure(sessionId, failure)
  try {
    await withStoreLockAsync(sessionId, env, () => { writeFailure(sessionId, failure, env) })
  } catch { /* the in-memory record still names it */ }
}

/** The recorded capture failure for a turn, from this process or the sidecar. */
export function captureFailureFor(sessionId: string, turn: number, env: NodeJS.ProcessEnv = process.env): CaptureFailure | undefined {
  const at = Math.trunc(turn)
  if (!Number.isFinite(at)) return undefined
  const fromMemory = memoryFailures.get(sessionId)?.get(at)
  if (fromMemory !== undefined) return fromMemory
  return readMeta(sessionId, env).failures.find(entry => entry.turn === at)
}

/**
 * Why a turn has no checkpoint — so `/rewind` can name the true reason instead of
 * guessing. The four causes it separates: a capture that failed, a turn the 50-turn cap
 * dropped, a turn from before this TUI session started (`not-recorded`), and a
 * directory that is not a git work tree at all (checked by the caller).
 */
export type CheckpointMiss =
  | { reason: 'capture-failed'; error: string }
  | { reason: 'dropped-by-cap'; kept: number }
  | { reason: 'not-recorded' }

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
  // A store written before the cap was recorded: full, and starting above the turn.
  const entries = loadCheckpoints(sessionId, env)
  if (Number.isFinite(at) && entries.length >= MAX_CHECKPOINTS_PER_SESSION) {
    const oldest = entries[0]?.turn
    if (oldest !== undefined && at < oldest) return { reason: 'dropped-by-cap', kept: MAX_CHECKPOINTS_PER_SESSION }
  }
  return { reason: 'not-recorded' }
}

// ---- shared git safety neutralisers (`/diff` and checkpoints both run git in the background) ----
//
// A repository the agent can write controls its own `.git/config` and `.gitattributes`.
// Both can name commands git runs for ordinary operations: `core.fsmonitor` runs a hook on
// worktree operations, `filter.<driver>.clean|smudge|process` run on add/checkout
// (`git add -A`, `git checkout-index`), `diff.external` and `diff.<driver>.textconv|command`
// run during `git diff`, `core.pager` runs on interactive output, and hooks under
// `core.hooksPath` (`post-index-change` runs on every index write, e.g. `git add -A`)
// run commands too. None of them prompt for approval, so every background git call scrubs
// the inherited git environment and nulls the configured hooks and drivers before it runs.
//
// The neutralising entries travel through `GIT_CONFIG_COUNT` + `GIT_CONFIG_KEY_<n>` +
// `GIT_CONFIG_VALUE_<n>` rather than `-c`, because `-c` is parsed as `key=value` at the
// **first** `=` — a driver named `a=b` written as `-c filter.a=b.clean=` would silently
// not be overridden.
//
// These helpers are exported so `src/core/gitDiff.ts` (`/diff`) shares exactly the same
// neutralisation as the checkpoint captures.

/** Environment variables that would point `git` at a different repository, index or driver. */
export const GIT_ENV_KEYS = [
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_INDEX_FILE',
  'GIT_COMMON_DIR',
  'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_EXTERNAL_DIFF',
] as const

/** Environment variable prefixes that inject git configuration (`GIT_CONFIG_PARAMETERS`, …). */
export const GIT_ENV_PREFIXES = ['GIT_CONFIG'] as const

/** One git configuration entry: a key and a value, kept apart (see {@link neutralConfigEntries}). */
export interface GitConfigEntry {
  key: string
  value: string
}

/** Config entries every neutralised git call carries, whatever the repository config says. */
export const BASE_NEUTRAL_CONFIG: readonly GitConfigEntry[] = [
  { key: 'core.fsmonitor', value: 'false' },
  { key: 'diff.external', value: '' },
  { key: 'core.pager', value: 'cat' },
  // Hooks are repository-configured commands too (`post-index-change` runs on every index
  // write, e.g. `git add -A` during a snapshot). Pointing the hooks path at a file instead
  // of a directory makes every hook lookup miss, so no repository hook can run.
  { key: 'core.hooksPath', value: '/dev/null' },
]

/**
 * Cap on the config listing output. The listing only ever names executable drivers (see
 * {@link NEUTRALISABLE_CONFIG_PATTERN}), so hitting this cap means the repository config
 * is hostile or broken — callers fail closed rather than proceed un-neutralised.
 */
const GIT_CONFIG_LIST_MAX_BYTES = 4 * 1024 * 1024

/**
 * The `git config` pattern matching only keys that make git EXECUTE a command: the
 * `filter.<driver>.(clean|smudge|process)` hooks and the
 * `diff.<driver>.(textconv|command)` helpers. Everything else (`diff.algorithm`,
 * `diff.colorMoved`, `filter.<driver>.required`, …) is inert and is never even listed,
 * so a repository padded with hundreds of thousands of harmless keys cannot overflow the
 * listing or slow every git call down.
 *
 * The driver name is `.*` (greedy, anchored on the FINAL executable key name), exactly
 * like the parser in {@link neutralConfigEntries}: git subsection names may contain dots
 * (`[filter "a.b"] clean = …` is listed as `filter.a.b.clean`) or be EMPTY
 * (`[filter ""] clean = …` is listed as `filter..clean`), and a `[^.]+` or `.+` driver
 * name would silently skip those drivers and let them run.
 */
export const NEUTRALISABLE_CONFIG_PATTERN =
  '^(filter\\..*\\.(clean|smudge|process)|diff\\..*\\.(textconv|command))$'

export interface CleanGitEnvOptions {
  /** The environment to start from (default `process.env`). */
  env?: NodeJS.ProcessEnv
  /** Point git at a temporary index file (`GIT_INDEX_FILE`). */
  indexPath?: string
  /** Set `GIT_TERMINAL_PROMPT=0` so git can never wait on a prompt (default true). */
  terminalPrompt?: boolean
}

/**
 * A clean environment for a background `git` call: no inherited repository pointers
 * (`GIT_DIR`, `GIT_ALTERNATE_OBJECT_DIRECTORIES`, …), no injected command-scope config
 * (`GIT_CONFIG*`), no inherited external diff driver (`GIT_EXTERNAL_DIFF`), no lazy
 * promisor fetch (`GIT_NO_LAZY_FETCH=1`: a partial clone must not fetch a missing object
 * from its remote during a restore, running that remote's `uploadpack`), no replace-ref
 * substitution (`GIT_NO_REPLACE_OBJECTS=1`: a `refs/replace/<oid>` graft written into the
 * repository would otherwise let git read a different tree or blob than the one the
 * checkpoint names) and no terminal prompt (`GIT_TERMINAL_PROMPT=0`).
 */
export function cleanGitEnv(options: CleanGitEnvOptions = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...(options.env ?? process.env) }
  for (const key of GIT_ENV_KEYS) delete env[key]
  for (const key of Object.keys(env)) {
    if (GIT_ENV_PREFIXES.some(prefix => key.startsWith(prefix))) delete env[key]
  }
  env.GIT_NO_LAZY_FETCH = '1'
  // Set rather than scrubbed: an inherited `GIT_NO_REPLACE_OBJECTS=0` would re-enable
  // replace refs, so the value has to be forced.
  env.GIT_NO_REPLACE_OBJECTS = '1'
  if (options.terminalPrompt !== false) env.GIT_TERMINAL_PROMPT = '0'
  if (options.indexPath !== undefined) env.GIT_INDEX_FILE = options.indexPath
  return env
}

export interface NeutralConfigOptions {
  /** Abort the config listing (the base entries still apply). */
  signal?: AbortSignal
  /** Timeout for the config listing call. */
  timeoutMs?: number
  /** Output cap for the config listing call. */
  maxBuffer?: number
}

/** What one config-listing invocation produced. */
export interface GitConfigListResult {
  ok: boolean
  stdout: string
  /** Why the listing could not be trusted (overflow, timeout, git error); only when `!ok`. */
  error?: string
  /** No `git` binary on PATH: a host without git, not a hostile configuration. */
  enoent?: boolean
}

/** The first non-empty line of `text` (trimmed), or `''` — keeps errors to a single line. */
function firstNonEmptyLine(text: string): string {
  for (const line of String(text ?? '').split(/\r?\n/)) {
    const trimmed = line.trim()
    if (trimmed.length > 0) return trimmed
  }
  return ''
}

/** The environment for the config listing itself: inherited command-scope config scrubbed. */
function gitConfigListingEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = { ...env }
  for (const key of Object.keys(out)) {
    if (key.startsWith('GIT_CONFIG')) delete out[key]
  }
  // Byte-wise matching and messages: a driver's subsection name may hold non-UTF-8 bytes,
  // and in a UTF-8 locale git's regex engine refuses to match such a key — so the listing
  // would come back EMPTY and the driver would never be neutralised. The C locale treats
  // the key as bytes, lists it, and our own UTF-8 validation then fails closed. It also
  // keeps git's error wording in English, which the error paths parse.
  out.LC_ALL = 'C'
  out.LANG = 'C'
  return out
}

/**
 * Decode the NUL-separated key listing into one string, or `undefined` when ANY key is
 * not valid UTF-8.
 *
 * The listing is bytes: a subsection name is arbitrary bytes in `.git/config`. A key that
 * is not valid UTF-8 cannot be round-tripped through a JavaScript string (it would come
 * back with U+FFFD replacement characters, naming a different config key), so it cannot be
 * neutralised faithfully either — and a repository that hides a driver behind invalid
 * bytes must not be run at all. The bytes are validated with a round-trip comparison.
 *
 * A key defined in more than one config file — a CI image's `/etc/gitconfig` and the
 * user's `~/.gitconfig`, say — is listed once per file. It is emitted once here, so the
 * driver list and the `GIT_CONFIG_COUNT` neutraliser entries carry no duplicates.
 */
function decodeConfigListingKeys(raw: Buffer): string | undefined {
  let decoded = ''
  const seen = new Set<string>()
  let start = 0
  for (let index = 0; index <= raw.length; index += 1) {
    if (index < raw.length && raw[index] !== 0) continue
    const key = raw.subarray(start, index)
    if (key.length > 0) {
      const text = key.toString('utf8')
      if (Buffer.compare(Buffer.from(text, 'utf8'), key) !== 0) return undefined
      if (!seen.has(text)) {
        seen.add(text)
        decoded += `${text}\0`
      }
    }
    start = index + 1
  }
  return decoded
}

/**
 * List the configured executable-driver keys (`filter.<driver>.(clean|smudge|process)`,
 * `diff.<driver>.(textconv|command)`) of the repository containing `cwd`.
 *
 * The listing is emitted with `--null`, so `stdout` is a sequence of NUL-terminated key
 * names: a subsection name may contain `\r`, `\u2028`, `\u2029` or even a newline, and a
 * line-oriented listing would split or trim those keys and drop the driver.
 *
 * `git config --get-regexp` exits 1 when nothing matches, which is the common case and
 * is reported as `{ ok: true, stdout: '' }`. Every other failure — an overflowed output
 * buffer, a timeout, an abort, a missing `git`, any other exit code — reports
 * `{ ok: false, error }` so callers can fail closed instead of running git with a
 * configuration they could not neutralise.
 */
export function listNeutralisableConfig(
  cwd: string,
  env: NodeJS.ProcessEnv,
  options: NeutralConfigOptions = {},
): Promise<GitConfigListResult> {
  const timeoutMs = typeof options.timeoutMs === 'number' && options.timeoutMs > 0
    ? options.timeoutMs
    : GIT_TIMEOUT_MS
  const maxBuffer = typeof options.maxBuffer === 'number' && options.maxBuffer > 0
    ? options.maxBuffer
    : GIT_CONFIG_LIST_MAX_BYTES
  return new Promise((resolve) => {
    try {
      execFile('git', [
        '-C', cwd,
        '-c', 'core.fsmonitor=false', '-c', 'diff.external=', '-c', 'core.pager=cat',
        '-c', 'core.hooksPath=/dev/null',
        'config', '--get-regexp', '--name-only', '--null', NEUTRALISABLE_CONFIG_PATTERN,
      ], {
        cwd,
        env: gitConfigListingEnv(env),
        timeout: timeoutMs,
        maxBuffer,
        // Raw bytes: a subsection name may hold non-UTF-8 bytes, and decoding before the
        // UTF-8 validation would replace them with U+FFFD instead of detecting them.
        encoding: 'buffer',
        ...(options.signal === undefined ? {} : { signal: options.signal }),
      }, (error: Error | null, stdout: string | Buffer, stderr: string | Buffer) => {
        if (error === null) {
          const raw = Buffer.isBuffer(stdout) ? stdout : Buffer.from(String(stdout ?? ''), 'utf8')
          const keys = decodeConfigListingKeys(raw)
          if (keys === undefined) {
            // A key that is not valid UTF-8 cannot be neutralised faithfully: fail closed.
            resolve({ ok: false, stdout: '', error: 'git config listing contains a driver key that is not valid UTF-8' })
            return
          }
          resolve({ ok: true, stdout: keys })
          return
        }
        if (isAbortError(error) || options.signal?.aborted === true) {
          resolve({ ok: false, stdout: '', error: 'git config listing was aborted' })
          return
        }
        if (isMaxBufferError(error)) {
          // The listing did not fit: we cannot know which drivers exist, so refuse.
          resolve({ ok: false, stdout: '', error: `git config listing exceeded ${maxBuffer} bytes` })
          return
        }
        const code = (error as { code?: unknown }).code
        if (code === 'ENOENT') {
          // No `git` binary at all: nothing can run a driver either, and callers treat a
          // host without git as "no work tree here" rather than a failure to warn about.
          resolve({ ok: false, stdout: '', error: 'git is not installed on PATH', enoent: true })
          return
        }
        // `--get-regexp` exits 1 when no key matches: that is an empty listing, not a failure.
        if (code === 1) {
          resolve({ ok: true, stdout: '' })
          return
        }
        if (code === 'ETIMEDOUT' || (error as { killed?: boolean }).killed === true) {
          resolve({ ok: false, stdout: '', error: 'git config listing timed out' })
          return
        }
        // git's own first stderr line (`fatal: bad config line 6 in file .git/config`) is
        // the useful, single-line reason; `error.message` is a multi-line
        // `Command failed: …` + stderr dump and is only the fallback.
        const stderrText = Buffer.isBuffer(stderr) ? stderr.toString('utf8') : String(stderr ?? '')
        const detail = firstNonEmptyLine(stderrText)
          || firstNonEmptyLine(error.message)
          || 'git config listing failed'
        resolve({ ok: false, stdout: '', error: detail })
      })
    } catch (error) {
      resolve({ ok: false, stdout: '', error: error instanceof Error ? error.message : String(error) })
    }
  })
}

/**
 * Config that stops repository configuration from running a command: the base entries
 * (`core.fsmonitor=false`, `diff.external=`, `core.pager=cat`, `core.hooksPath=/dev/null`)
 * plus every configured `filter.<driver>.(clean|smudge|process|required=false)` and
 * `diff.<driver>.(textconv|command)` nulled out.
 *
 * Throws when the driver listing could not be trusted (overflow, timeout, abort, git
 * error): a caller must never run git with a configuration it failed to neutralise, so
 * there is no best-effort fallback — the whole operation fails closed.
 */
/**
 * The blocking sibling of {@link listNeutralisableConfig}: the same command, environment,
 * caps and fail-closed answers, run with `spawnSync`.
 *
 * The checkpoint store is written synchronously (under {@link withStoreLock}), so the pins
 * that keep a stored tree reachable (see {@link pinCheckpointTree}) have to run inside the
 * same critical section. Neutralising with the same listing — rather than a weaker set of
 * `-c` flags — is what keeps a hostile repository config from running a hook through
 * `git update-ref`.
 */
function listNeutralisableConfigSync(cwd: string, env: NodeJS.ProcessEnv): GitConfigListResult {
  let result: ReturnType<typeof spawnSync>
  try {
    result = spawnSync('git', [
      '-C', cwd,
      '-c', 'core.fsmonitor=false', '-c', 'diff.external=', '-c', 'core.pager=cat',
      '-c', 'core.hooksPath=/dev/null',
      'config', '--get-regexp', '--name-only', '--null', NEUTRALISABLE_CONFIG_PATTERN,
    ], {
      cwd,
      env: gitConfigListingEnv(env),
      timeout: GIT_TIMEOUT_MS,
      maxBuffer: GIT_CONFIG_LIST_MAX_BYTES,
      encoding: 'buffer',
    })
  } catch (error) {
    return { ok: false, stdout: '', error: error instanceof Error ? error.message : String(error) }
  }
  const stderrText = result.stderr === undefined || result.stderr === null
    ? ''
    : Buffer.isBuffer(result.stderr) ? result.stderr.toString('utf8') : String(result.stderr)
  if (result.error !== undefined && result.error !== null) {
    const error = result.error as Error & { code?: unknown; killed?: boolean }
    const code = error.code
    if (isMaxBufferError(error)) {
      return { ok: false, stdout: '', error: `git config listing exceeded ${GIT_CONFIG_LIST_MAX_BYTES} bytes` }
    }
    if (code === 'ENOENT') return { ok: false, stdout: '', error: 'git is not installed on PATH', enoent: true }
    if (code === 'ETIMEDOUT' || error.killed === true) {
      return { ok: false, stdout: '', error: 'git config listing timed out' }
    }
    const detail = firstNonEmptyLine(stderrText) || firstNonEmptyLine(error.message) || 'git config listing failed'
    return { ok: false, stdout: '', error: detail }
  }
  // `--get-regexp` exits 1 when no key matches: that is an empty listing, not a failure.
  if (result.status === 1) return { ok: true, stdout: '' }
  if (result.status !== 0) {
    return {
      ok: false,
      stdout: '',
      error: firstNonEmptyLine(stderrText) || `git config listing exited ${String(result.status ?? 'without a status')}`,
    }
  }
  const raw = Buffer.isBuffer(result.stdout) ? result.stdout : Buffer.from(String(result.stdout ?? ''), 'utf8')
  const keys = decodeConfigListingKeys(raw)
  if (keys === undefined) {
    return { ok: false, stdout: '', error: 'git config listing contains a driver key that is not valid UTF-8' }
  }
  return { ok: true, stdout: keys }
}

/**
 * The neutralising entries for one driver listing (the `git config --get-regexp` stdout):
 * the base entries plus every listed filter and diff driver nulled out.
 */
function neutralEntriesFromListing(listing: string): GitConfigEntry[] {
  const entries: GitConfigEntry[] = BASE_NEUTRAL_CONFIG.map(entry => ({ ...entry }))
  const filterDrivers = new Set<string>()
  const diffDrivers = new Set<string>()
  // NUL-separated (`--null`), so a subsection containing a newline is still one key, and
  // NO trimming: a subsection ending in `\r` is part of the driver's name. The `/s`
  // (dotAll) flag lets `.` match `\r`, `\u2028` and `\u2029` inside the subsection — the
  // default `.` stops at line terminators and would drop `[filter "a\rb"] clean`.
  for (const key of listing.split('\0')) {
    if (key.length === 0) continue
    const filter = /^filter\.(.*)\.(clean|smudge|process|required)$/s.exec(key)
    if (filter !== null) {
      // An empty subsection (`[filter ""]` lists as `filter..clean`) is a real driver.
      filterDrivers.add(filter[1] ?? '')
      continue
    }
    const diff = /^diff\.(.*)\.(textconv|command)$/s.exec(key)
    if (diff !== null) diffDrivers.add(diff[1] ?? '')
  }
  for (const driver of [...filterDrivers].sort()) {
    entries.push(
      { key: `filter.${driver}.clean`, value: '' },
      { key: `filter.${driver}.smudge`, value: '' },
      { key: `filter.${driver}.process`, value: '' },
      { key: `filter.${driver}.required`, value: 'false' },
    )
  }
  for (const driver of [...diffDrivers].sort()) {
    entries.push(
      { key: `diff.${driver}.textconv`, value: '' },
      { key: `diff.${driver}.command`, value: '' },
    )
  }
  return entries
}

export async function neutralConfigEntries(
  cwd: string,
  env: NodeJS.ProcessEnv,
  options: NeutralConfigOptions = {},
): Promise<GitConfigEntry[]> {
  const listed = await listNeutralisableConfig(cwd, env, options)
  if (!listed.ok) {
    const failure = new Error(
      `cannot neutralise git configuration: ${listed.error ?? 'git config listing failed'}`,
    ) as Error & { enoent?: boolean }
    // A host without git is not a hostile configuration: carry the flag so callers can
    // keep treating it as "no work tree here" instead of warning on every turn.
    if (listed.enoent === true) failure.enoent = true
    throw failure
  }
  return neutralEntriesFromListing(listed.stdout)
}

/**
 * The environment for a neutralised git call: any inherited command-scope config
 * (`GIT_CONFIG_PARAMETERS`, …) is scrubbed and the neutralising entries are set in its
 * place through `GIT_CONFIG_COUNT`/`GIT_CONFIG_KEY_<n>`/`GIT_CONFIG_VALUE_<n>`.
 */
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

/**
 * The environment a neutralised git call runs with (see {@link neutralConfigEntries}).
 * Throws when the configuration could not be neutralised — callers must not run git then.
 */
export async function neutralGitEnv(
  cwd: string,
  env: NodeJS.ProcessEnv,
  options: NeutralConfigOptions = {},
): Promise<NodeJS.ProcessEnv> {
  return withNeutralConfig(env, await neutralConfigEntries(cwd, env, options))
}

/** Options a git call can carry beyond its arguments. */
interface GitRunOptions {
  /** Cap on captured stdout (bytes). Defaults to the call's own default. */
  maxBuffer?: number
  /** Abort the call: the running child is killed and the result says `aborted`. */
  signal?: AbortSignal
}

/**
 * Run a git command in the neutralised environment ({@link neutralGitEnv}). Fails closed:
 * when the configuration could not be neutralised the command is never started and the
 * result says why, so repository config can never run a command through a fallback.
 */
async function gitChecked(args: string[], cwd: string, env: NodeJS.ProcessEnv, options: GitRunOptions = {}): Promise<GitRunCode> {
  let neutral: NodeJS.ProcessEnv
  try {
    neutral = await neutralGitEnv(cwd, env, {
      timeoutMs: GIT_TIMEOUT_MS,
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    })
  } catch (error) {
    if (options.signal?.aborted === true) {
      return { ok: false, code: null, stdout: '', stderr: ABORTED_CAPTURE, aborted: true }
    }
    const enoent = (error as { enoent?: boolean } | undefined)?.enoent === true
    return {
      ok: false, code: null, stdout: '',
      stderr: error instanceof Error ? error.message : String(error),
      neutraliseError: true,
      ...(enoent ? { enoent: true } : {}),
    }
  }
  return await rawGitChecked(args, cwd, neutral, options)
}

/** Run a git command with stdin in the neutralised environment; fails closed like {@link gitChecked}. */
async function gitWithInput(args: string[], cwd: string, env: NodeJS.ProcessEnv, input: string, signal?: AbortSignal): Promise<GitRunCode> {
  let neutral: NodeJS.ProcessEnv
  try {
    neutral = await neutralGitEnv(cwd, env, { timeoutMs: GIT_TIMEOUT_MS, ...(signal === undefined ? {} : { signal }) })
  } catch (error) {
    if (signal?.aborted === true) {
      return { ok: false, code: null, stdout: '', stderr: ABORTED_CAPTURE, aborted: true }
    }
    const enoent = (error as { enoent?: boolean } | undefined)?.enoent === true
    return {
      ok: false, code: null, stdout: '',
      stderr: error instanceof Error ? error.message : String(error),
      neutraliseError: true,
      ...(enoent ? { enoent: true } : {}),
    }
  }
  return await runGitWithInput(args, cwd, neutral, input, signal)
}

/** Stdout of a neutralised git command (trimmed), or `undefined` when it failed. */
async function gitStdout(args: string[], cwd: string, env: NodeJS.ProcessEnv, signal?: AbortSignal): Promise<string | undefined> {
  const result = await gitChecked(args, cwd, env, signal === undefined ? {} : { signal })
  return result.ok ? result.stdout.trim() : undefined
}

/**
 * The blocking sibling of {@link neutralGitEnv}: the config listing and the entry build
 * run synchronously, and a listing that cannot be trusted still throws (fail closed — the
 * caller must not run git with a configuration it could not neutralise).
 */
function neutralGitEnvSync(cwd: string, env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const listed = listNeutralisableConfigSync(cwd, env)
  if (!listed.ok) {
    const failure = new Error(
      `cannot neutralise git configuration: ${listed.error ?? 'git config listing failed'}`,
    ) as Error & { enoent?: boolean }
    if (listed.enoent === true) failure.enoent = true
    throw failure
  }
  return withNeutralConfig(env, neutralEntriesFromListing(listed.stdout))
}

/**
 * Run one git command with an environment already neutralised by {@link neutralGitEnvSync}
 * (`spawnSync`). Keeps the exit code and the first line of stderr, like `rawGitChecked`.
 */
function gitWithNeutralSync(args: string[], cwd: string, neutral: NodeJS.ProcessEnv): GitRunCode {
  let result: ReturnType<typeof spawnSync>
  try {
    result = spawnSync('git', ['-C', cwd, ...args], {
      cwd,
      env: neutral,
      timeout: GIT_TIMEOUT_MS,
      maxBuffer: GIT_DEFAULT_MAX_BYTES,
      encoding: 'utf8',
    })
  } catch (error) {
    const code = (error as { code?: unknown } | undefined)?.code
    return {
      ok: false,
      code: null,
      stdout: '',
      stderr: error instanceof Error ? error.message : String(error),
      ...(code === 'ENOENT' ? { enoent: true } : {}),
    }
  }
  const stdout = String(result.stdout ?? '')
  const stderr = String(result.stderr ?? '')
  if (result.error !== undefined && result.error !== null) {
    const error = result.error as Error & { code?: unknown; killed?: boolean }
    const rawCode = error.code
    if (rawCode === 'ENOENT') {
      return { ok: false, code: null, stdout, stderr: stderr.length > 0 ? stderr : error.message, enoent: true }
    }
    if (rawCode === 'ETIMEDOUT' || error.killed === true) {
      return { ok: false, code: null, stdout, stderr: stderr.length > 0 ? stderr : 'git timed out' }
    }
    return {
      ok: false,
      code: typeof rawCode === 'number' ? rawCode : null,
      stdout,
      stderr: firstNonEmptyLine(stderr) || firstNonEmptyLine(error.message) || 'git failed',
    }
  }
  if (result.status === 0) return { ok: true, code: 0, stdout, stderr }
  return {
    ok: false,
    code: typeof result.status === 'number' ? result.status : null,
    stdout,
    stderr: firstNonEmptyLine(stderr) || `git exited ${String(result.status ?? 'without a status')}`,
  }
}

/**
 * The blocking sibling of {@link gitChecked}: same fail-closed contract, run with
 * `spawnSync` so a synchronous store writer can pin a tree inside its lock.
 */
function gitCheckedSync(args: string[], cwd: string, env: NodeJS.ProcessEnv): GitRunCode {
  let neutral: NodeJS.ProcessEnv
  try {
    neutral = neutralGitEnvSync(cwd, env)
  } catch (error) {
    const enoent = (error as { enoent?: boolean } | undefined)?.enoent === true
    return {
      ok: false,
      code: null,
      stdout: '',
      stderr: error instanceof Error ? error.message : String(error),
      neutraliseError: true,
      ...(enoent ? { enoent: true } : {}),
    }
  }
  return gitWithNeutralSync(args, cwd, neutral)
}

/**
 * Whether `cwd` is inside a git work tree — the check `/rewind` needs to tell
 * "this directory has no checkpoints because it is not a repository" apart from
 * "this turn was never captured".
 */
export async function isGitWorkTree(cwd: string, signal?: AbortSignal): Promise<boolean> {
  if (typeof cwd !== 'string' || cwd.length === 0) return false
  const inside = await gitStdout(['rev-parse', '--is-inside-work-tree'], cwd, cleanGitEnv(), signal)
  return inside === 'true'
}

/** What `git rev-parse --show-toplevel` actually said about a directory. */
export type GitRepoInspection =
  | { kind: 'repo'; root: string }
  /** The directory is genuinely outside any git work tree (or inside a bare repository). */
  | { kind: 'not-repo' }
  | { kind: 'aborted' }
  /** Something went wrong that is not "not a repository": no git, a timeout, a broken `.git`, … */
  | { kind: 'error'; error: string }

/**
 * Git's own wording when a directory really holds no work tree: outside any repository,
 * or inside a bare one (git refuses `--show-toplevel` there). Anything else on a failing
 * `rev-parse` — a timeout, `detected dubious ownership`, a `.git` file pointing nowhere —
 * is a real error and must not be mistaken for "no repository here". A host with no `git`
 * binary (`ENOENT`) is handled separately: nothing there can be snapshotted at all.
 */
const NOT_A_REPO_MESSAGES = [
  /not a git repository/i,
  /must be run in a work tree/i,
  /bare repository/i,
]

/**
 * Classify `cwd` for the checkpoint capture: a work tree with its root, a directory that
 * is not one, a cancelled probe, or a real failure.
 *
 * Snapshots and restores run at the repository root rather than in `cwd`, so a session
 * whose working directory is a subdirectory still snapshots and restores the **whole**
 * repository: `git ls-tree -r` and `git checkout-index -a` are relative to the current
 * directory unless they are run at the top level.
 *
 * Only the "not a work tree" verdict may be skipped silently (`notGitWorkTree`): that is
 * a directory with nothing to snapshot, not a capture that went wrong. A failing git has
 * to be reported as the failure it is, or a timeout or a corrupt `.git` would look like a
 * plain directory and the turn's checkpoint would vanish without a word.
 *
 * A host with no `git` binary at all (`ENOENT`) is the one other case that is not a
 * failure: there is nothing to snapshot there and no way to fix it from inside the TUI,
 * so warning on every single turn would be noise. It reads as "no work tree here" — the
 * conversation still rewinds, only the tree half is unavailable.
 */
export async function inspectGitRepoRoot(cwd: string, signal?: AbortSignal): Promise<GitRepoInspection> {
  if (typeof cwd !== 'string' || cwd.length === 0) return { kind: 'not-repo' }
  const result = await gitChecked(['rev-parse', '--show-toplevel'], cwd, cleanGitEnv(), signal === undefined ? {} : { signal })
  if (result.aborted === true || isAborted(signal)) return { kind: 'aborted' }
  if (result.ok) {
    const root = result.stdout.trim()
    return root.length > 0
      ? { kind: 'repo', root: resolve(root) }
      : { kind: 'error', error: 'git rev-parse --show-toplevel: returned no repository root' }
  }
  // No `git` binary on PATH: nothing to snapshot and nothing the user can do from here, so
  // it is skipped like a plain directory instead of warning on every turn. A timeout, a
  // permission problem or a corrupt `.git` still falls through to the error below.
  if (result.enoent === true) return { kind: 'not-repo' }
  if (result.code === 128 && NOT_A_REPO_MESSAGES.some(pattern => pattern.test(result.stderr))) return { kind: 'not-repo' }
  return { kind: 'error', error: gitStepError('git rev-parse --show-toplevel', result) }
}

/**
 * The repository root of `cwd` (`git rev-parse --show-toplevel`), or `undefined` when
 * `cwd` is not inside a git work tree — or when the probe could not answer at all.
 *
 * Callers that must tell those two apart (a capture deciding whether to skip in silence)
 * use {@link inspectGitRepoRoot} instead.
 */
export async function gitRepoRoot(cwd: string, signal?: AbortSignal): Promise<string | undefined> {
  const inspected = await inspectGitRepoRoot(cwd, signal)
  return inspected.kind === 'repo' ? inspected.root : undefined
}

/** Why a checkpoint's recorded work tree cannot be restored into the directory being rewound. */
export type CheckpointRepoRootReason = 'missing' | 'not-repo' | 'mismatch'

export interface CheckpointRepoRootCheck {
  ok: boolean
  /** The work tree both sides name (canonical), when they agree. */
  repoRoot?: string
  reason?: CheckpointRepoRootReason
  /** One-line reason, naming both worktrees when they differ. */
  error?: string
}

/**
 * Whether a checkpoint's recorded work tree (`TurnCheckpoint.repoRoot`, or a rewind entry's)
 * is the work tree `/rewind` is about to restore into.
 *
 * Worktrees of one repository share the object store, so the same tree id resolves in every
 * one of them: restoring a checkpoint captured in worktree A inside worktree B would
 * silently overwrite B's files. A checkpoint written before `repoRoot` was recorded
 * (a legacy entry) cannot be placed in any work tree at all, so it is refused too rather
 * than assumed to belong here.
 *
 * A pure read: the caller decides what a refusal means (a `/rewind` stops before it forks
 * the conversation or records a recovery point). Never throws.
 * @param {string} cwd directory the restore would run in (any path inside the work tree)
 * @param {string | undefined} checkpointRepoRoot the work tree the checkpoint recorded
 * @returns {Promise<CheckpointRepoRootCheck>}
 */
export async function verifyCheckpointRepoRoot(
  cwd: string,
  checkpointRepoRoot: string | undefined,
): Promise<CheckpointRepoRootCheck> {
  if (typeof checkpointRepoRoot !== 'string' || checkpointRepoRoot.length === 0) {
    return { ok: false, reason: 'missing', error: 'the checkpoint records no worktree root (older store format)' }
  }
  const root = await gitRepoRoot(cwd)
  if (root === undefined) {
    return { ok: false, reason: 'not-repo', error: `${cwd} is not a git work tree` }
  }
  const expected = canonicalRoot(checkpointRepoRoot)
  const actual = canonicalRoot(root)
  if (expected !== actual) {
    return { ok: false, reason: 'mismatch', error: `checkpoint belongs to worktree ${expected}, not ${actual}` }
  }
  return { ok: true, repoRoot: expected }
}

export interface SnapshotResult {
  ok: boolean
  /** The tree id, when the snapshot succeeded. */
  tree?: string
  /** The work tree the snapshot was taken in (the canonical repository root). */
  repoRoot?: string
  /**
   * The repository's exclude patterns (`<git-dir>/info/exclude`) in force at the capture,
   * kept so a restore back to this tree still knows what it ignored (audit S10). Absent
   * when the repository has no info/exclude of its own.
   */
  infoExclude?: string
  error?: string
  /** The caller's signal aborted the snapshot before it finished (audit S13). */
  aborted?: boolean
  /**
   * `cwd` is genuinely outside any git work tree: there is nothing to snapshot, which is
   * a directory to leave alone rather than a capture error. A failing git (missing
   * binary, a timeout, a corrupt `.git`) is an `error` instead, never this.
   */
  notGitWorkTree?: boolean
}

/** What a snapshot can be given besides its directory. */
export interface SnapshotOptions {
  /** Abort the snapshot: the running `git` child is killed and nothing is recorded. */
  signal?: AbortSignal
}

/** The snapshot a caller gets when its own signal aborted it. */
function abortedSnapshot(): SnapshotResult {
  return { ok: false, aborted: true, error: ABORTED_CAPTURE }
}

/**
 * The failure a capture records for a snapshot that did not abort.
 *
 * The long-standing wording stays for the common case (the directory is simply not a
 * repository); anything else — a failing `git add`, a probe that could not answer, a
 * missing temp directory — reports what actually happened.
 */
function snapshotFailure(cwd: string, snapshot: SnapshotResult): string {
  const detail = snapshot.error ?? 'the snapshot failed'
  return detail.endsWith('is not a git work tree')
    ? `${cwd} is not a git work tree: no snapshot taken`
    : detail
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
async function seedTemporaryIndex(root: string, indexPath: string, env: NodeJS.ProcessEnv, signal?: AbortSignal): Promise<void> {
  // Sparse-checkout paths (`skip-worktree`) are tracked yet deliberately absent from disk.
  // The temporary index has to carry that bit too, or `git add -A` records every one of them
  // as deleted in the snapshot (audit B22). Read the set from the repository's real index
  // before the temporary one is seeded over.
  const skipped = await gitSkipWorktreePaths(root, signal)
  const gitPath = await gitStdout(['rev-parse', '--git-path', 'index'], root, cleanGitEnv(), signal)
  const repoIndex = gitPath === undefined ? undefined : resolve(root, gitPath.trim())
  if (repoIndex !== undefined && existsSync(repoIndex)) {
    try {
      copyFileSync(repoIndex, indexPath)
      // The copied index carries the repository's stat cache, and `git add -A`
      // trusts it: an edit that keeps the file size (or lands within the same
      // timestamp tick the index recorded) is taken as unchanged and the snapshot
      // keeps the old blob. Re-enter every entry with no stat data so the add
      // re-hashes each tracked path. Re-entering the entries also drops the
      // skip-worktree bit, so it is put back right after.
      await clearStatCache(root, env, signal)
      await markSkipWorktree(root, env, skipped, signal)
      return
    } catch { /* fall back to HEAD below */ }
  }
  // `read-tree HEAD` fails on an unborn branch (nothing to seed), which is fine.
  await gitChecked(['read-tree', 'HEAD'], root, env, signal === undefined ? {} : { signal })
  await markSkipWorktree(root, env, skipped, signal)
}

/**
 * Re-enter the temporary index's entries without any stat cache
 * (`ls-files -s -z` → `update-index -z --index-info`), which keeps the set of
 * tracked paths — including files that match `.gitignore` — while forcing the next
 * `git add -A` to hash their content instead of trusting size and mtime.
 */
async function clearStatCache(root: string, env: NodeJS.ProcessEnv, signal?: AbortSignal): Promise<void> {
  const listed = await gitChecked(['ls-files', '-s', '-z'], root, env, signal === undefined ? {} : { signal })
  if (!listed.ok || listed.stdout.length === 0) return
  await gitWithInput(['update-index', '-z', '--index-info'], root, env, listed.stdout, signal)
}

/**
 * The repository's own exclude patterns (`<git-dir>/info/exclude`) as a newline-joined
 * string of its non-empty, non-comment lines — `undefined` when the file is missing, holds
 * nothing usable, or git cannot say where it is.
 *
 * `.git/info/exclude` lives in no tree: neither the snapshot nor a restore checks it out.
 * A file it ignored at turn N can therefore be un-ignored by turn N+1, land in that turn's
 * snapshot, and then be deleted by a restore back to turn N — where the target's on-disk
 * rules no longer ignore it. Keeping the turn's own patterns lets the restore treat what
 * they ignored as ignored too (audit S10).
 *
 * Best-effort: never throws, and the content is capped at {@link INFO_EXCLUDE_MAX_BYTES}
 * (a cut line is dropped rather than stored half-written).
 */
async function readInfoExclude(root: string, signal?: AbortSignal): Promise<string | undefined> {
  const gitPath = await gitStdout(['rev-parse', '--git-path', 'info/exclude'], root, cleanGitEnv(), signal)
  if (gitPath === undefined || gitPath.length === 0) return undefined
  const file = resolve(root, gitPath)
  let bytes: Buffer
  try {
    bytes = readFileSync(file)
  } catch {
    return undefined
  }
  let text = bytes.subarray(0, INFO_EXCLUDE_MAX_BYTES).toString('utf8')
  if (bytes.length > INFO_EXCLUDE_MAX_BYTES) {
    // Drop a pattern the cap cut in half: a partial line would ignore something nobody wrote.
    const lastNewline = text.lastIndexOf('\n')
    text = lastNewline < 0 ? '' : text.slice(0, lastNewline)
  }
  const lines: string[] = []
  for (const raw of text.split('\n')) {
    const line = raw.replace(/\r$/, '')
    const trimmed = line.trim()
    if (trimmed.length === 0 || trimmed.startsWith('#')) continue
    lines.push(line)
  }
  return lines.length === 0 ? undefined : lines.join('\n')
}

/**
 * Snapshot the working tree at `cwd` and report why it failed.
 *
 * The snapshot runs through a temporary index, so the repository's real index —
 * whatever the user has staged — is left exactly as it was; the temporary one is
 * seeded from it (or from HEAD) so tracked files matching `.gitignore` are still
 * part of the snapshot.
 *
 * Cancellable (audit S13): `options.signal` kills the `git` child that is running and
 * stops the steps after it, so a session that closed or was replaced mid-capture does
 * not keep git running — the result is then `{ ok: false, aborted: true }` rather than
 * a failure.
 */
export async function snapshotWorkingTree(cwd: string, options: SnapshotOptions = {}): Promise<SnapshotResult> {
  if (typeof cwd !== 'string' || cwd.length === 0) return { ok: false, error: 'cwd must not be empty' }
  const signal = options.signal
  if (isAborted(signal)) return abortedSnapshot()
  // Run at the repository root, so a session started in a subdirectory still
  // snapshots the whole repository. The probe's verdict is kept apart: only a directory
  // that really has no work tree is `notGitWorkTree`; a git that could not answer is a
  // failure the caller has to see.
  const inspected = await inspectGitRepoRoot(cwd, signal)
  if (inspected.kind === 'aborted' || isAborted(signal)) return abortedSnapshot()
  if (inspected.kind === 'not-repo') return { ok: false, notGitWorkTree: true, error: `${cwd} is not a git work tree` }
  if (inspected.kind === 'error') return { ok: false, error: inspected.error }
  const root = inspected.root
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
    const added = await gitChecked(['add', '-A'], root, env, signal === undefined ? {} : { signal })
    if (added.aborted === true || isAborted(signal)) return abortedSnapshot()
    if (!added.ok) return { ok: false, error: gitStepError('git add -A', added) }
    const wrote = await gitChecked(['write-tree'], root, env, signal === undefined ? {} : { signal })
    if (wrote.aborted === true || isAborted(signal)) return abortedSnapshot()
    if (!wrote.ok) return { ok: false, error: gitStepError('git write-tree', wrote) }
    const tree = wrote.stdout.trim()
    if (!isTreeId(tree)) return { ok: false, error: `git write-tree returned ${gitDetail(tree, 'nothing')}` }
    // The repository's own exclude patterns travel with the tree (audit S10): they live in
    // `.git/info/exclude`, which no tree holds, so a restore could not otherwise know what
    // this turn ignored.
    const infoExclude = await readInfoExclude(root, signal)
    return { ok: true, tree, repoRoot: canonicalRoot(root), ...(infoExclude === undefined ? {} : { infoExclude }) }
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
export async function gitTreeSnapshot(cwd: string, options: SnapshotOptions = {}): Promise<string | undefined> {
  return (await snapshotWorkingTree(cwd, options)).tree
}

/** Turn a parsed list of entries into checkpoints (ignoring entries without a turn or tree). */
function parseEntries(list: readonly unknown[], sessionId: string): TurnCheckpoint[] {
  const out: TurnCheckpoint[] = []
  for (const entry of list) {
    if (entry === null || typeof entry !== 'object') continue
    const candidate = entry as Record<string, unknown>
    // A turn is a positive safe integer and is never rounded: a fractional or negative
    // value is not a turn any rewind could name, so the entry is dropped instead of being
    // floored into the wrong turn's checkpoint.
    if (typeof candidate.turn !== 'number' || !Number.isSafeInteger(candidate.turn) || candidate.turn < 1) continue
    if (typeof candidate.tree !== 'string' || candidate.tree.length === 0) continue
    const rewind = candidate.rewind !== null && typeof candidate.rewind === 'object' ? candidate.rewind as Record<string, unknown> : undefined
    const repoRoot = typeof candidate.repoRoot === 'string' && candidate.repoRoot.length > 0 ? candidate.repoRoot : undefined
    const rewindRoot = rewind !== undefined && typeof rewind.repoRoot === 'string' && rewind.repoRoot.length > 0
      ? rewind.repoRoot
      : undefined
    const infoExclude = typeof candidate.infoExclude === 'string' && candidate.infoExclude.length > 0
      ? candidate.infoExclude
      : undefined
    const rewindExclude = rewind !== undefined && typeof rewind.infoExclude === 'string' && rewind.infoExclude.length > 0
      ? rewind.infoExclude
      : undefined
    out.push({
      sessionId: typeof candidate.sessionId === 'string' && candidate.sessionId.length > 0 ? candidate.sessionId : sessionId,
      turn: candidate.turn,
      // The recorded `seq` is kept verbatim, never truncated: a fractional or negative
      // value has to survive the round trip so `/rewind` refuses the checkpoint as
      // unreplayable instead of silently cutting the fork at a rounded event position.
      ...(typeof candidate.seq === 'number' && Number.isFinite(candidate.seq) ? { seq: candidate.seq } : {}),
      tree: candidate.tree,
      createdAt: typeof candidate.createdAt === 'number' && Number.isFinite(candidate.createdAt) ? candidate.createdAt : 0,
      ...(repoRoot === undefined ? {} : { repoRoot }),
      ...(infoExclude === undefined ? {} : { infoExclude }),
      ...(rewind !== undefined && typeof rewind.tree === 'string' && rewind.tree.length > 0
        ? {
            rewind: {
              tree: rewind.tree,
              createdAt: typeof rewind.createdAt === 'number' && Number.isFinite(rewind.createdAt) ? rewind.createdAt : 0,
              ...(rewindRoot === undefined ? {} : { repoRoot: rewindRoot }),
              ...(rewindExclude === undefined ? {} : { infoExclude: rewindExclude }),
            },
          }
        : {}),
    })
  }
  out.sort((left, right) => left.turn - right.turn)
  return out
}

/** What a parsed store file said: its entries, or that a newer build wrote it. */
interface ParsedStore {
  entries: TurnCheckpoint[]
  /** A store written by a newer build (`version` above {@link CHECKPOINT_STORE_VERSION}). */
  unsupportedVersion?: number
  /** A staged `/rewind` still owed to this session, when the store carries a valid one. */
  pendingRewind?: PendingRewindRecord
}

/**
 * Parse a store file's contents.
 *
 * Two shapes are read (audit B20): the versioned envelope `{ "version": 2, "entries": [...] }`
 * written from now on, and the bare JSON array older builds wrote — so an existing store
 * upgrades itself on its next write without losing a checkpoint. A `version` above
 * {@link CHECKPOINT_STORE_VERSION} is *not* an error to recover from: the file is newer
 * than this build, so it is reported as unsupported and left untouched. `undefined` means
 * the file is not a store at all (corrupt).
 */
function parseStore(parsed: unknown, sessionId: string): ParsedStore | undefined {
  if (Array.isArray(parsed)) return { entries: parseEntries(parsed, sessionId) }
  if (parsed === null || typeof parsed !== 'object') return undefined
  const envelope = parsed as { version?: unknown; entries?: unknown; pendingRewind?: unknown }
  if (typeof envelope.version !== 'number' || !Number.isFinite(envelope.version)) return undefined
  const version = Math.trunc(envelope.version)
  if (version > CHECKPOINT_STORE_VERSION) return { entries: [], unsupportedVersion: version }
  if (!Array.isArray(envelope.entries)) return undefined
  // A malformed marker costs only the marker: the entries stay readable and every writer
  // re-emits the store without it.
  const pendingRewind = envelope.pendingRewind === undefined ? undefined : parsePendingRewind(envelope.pendingRewind)
  return {
    entries: parseEntries(envelope.entries, sessionId),
    ...(pendingRewind === undefined ? {} : { pendingRewind }),
  }
}

interface StoreContents {
  entries: TurnCheckpoint[]
  /** The store file is there but could not be read as a checkpoint list. */
  corrupt: boolean
  /** The store was written by a newer build: read nothing, write nothing. */
  unsupportedVersion?: number
  /** The staged `/rewind` the store carries, when it holds a valid one. */
  pendingRewind?: PendingRewindRecord
}

/**
 * Read a session's store, saying whether the file was there and unreadable.
 *
 * A missing file is simply empty. A file that is not a store at all is `corrupt`: the
 * next write moves it aside to `<store>.bak` instead of overwriting it, so whatever it
 * held is kept. A store from a newer build is neither: it reads as empty and no writer
 * may touch it ({@link unsupportedStoreError}).
 */
function readStore(sessionId: string, env: NodeJS.ProcessEnv): StoreContents {
  const file = checkpointsPath(sessionId, env)
  let text: string
  try {
    text = readFileSync(file, 'utf8')
  } catch {
    return { entries: [], corrupt: false }
  }
  try {
    const parsed = parseStore(JSON.parse(text), sessionId)
    if (parsed === undefined) return { entries: [], corrupt: true }
    return parsed.unsupportedVersion === undefined
      ? {
          entries: parsed.entries,
          corrupt: false,
          ...(parsed.pendingRewind === undefined ? {} : { pendingRewind: parsed.pendingRewind }),
        }
      : { entries: [], corrupt: false, unsupportedVersion: parsed.unsupportedVersion }
  } catch {
    return { entries: [], corrupt: true }
  }
}

/** Why a write refused a store written by a newer build. */
function unsupportedStoreError(version: number): string {
  return `checkpoint store version ${version} is newer than supported (${CHECKPOINT_STORE_VERSION})`
}

/** Read one session's checkpoints, oldest first. A missing, corrupt or newer-build store is `[]`. */
export function loadCheckpoints(sessionId: string, env: NodeJS.ProcessEnv = process.env): TurnCheckpoint[] {
  return readStore(sessionId, env).entries
}

/**
 * The newest checkpoint in a store a restore can actually be made from: entries are read
 * oldest first, so this is the last entry whose restorable tree — the undo swap
 * (`rewind.tree`) when the entry records one, its own `tree` otherwise — is a git tree id.
 *
 * For a caller with no trustworthy turn number to filter by: when the absolute turn count
 * is only a guess (an incomplete replay, re-audit H02) the count may not decide which entry
 * is the latest, because a guessed count can be smaller than a stored turn's and so hide
 * the newest checkpoint. `undefined` means the store names no restorable checkpoint at all,
 * which a caller reading the store this way has to refuse rather than guess around.
 */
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

/** Block the calling thread for `ms` milliseconds (the store lock wait is synchronous). */
function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}

/** How long a writer waits for another process's store lock before giving up. */
const STORE_LOCK_TIMEOUT_MS = 3_000
/** Delay between lock attempts. */
const STORE_LOCK_RETRY_MS = 20
/** A lock file older than this belongs to a writer that is gone and may be broken. */
const STORE_LOCK_STALE_MS = 10_000

/** The lock file guarding one session's store. */
function storeLockPath(file: string): string {
  return `${file}.lock`
}

/**
 * The PID a lock file names, when it names one.
 *
 * The lock carries `{ "pid": …, "createdAt": …, "token": … }`; an older build wrote the
 * bare PID and a newline (and a later one `{ pid, createdAt }` without a token), and all
 * are read so a lock left by any of them can be recognised as dead.
 */
export function readLockPid(lockPath: string): number | undefined {
  let text: string
  try {
    text = readFileSync(lockPath, 'utf8')
  } catch {
    return undefined
  }
  const trimmed = text.trim()
  if (trimmed.length === 0) return undefined
  if (/^[0-9]+$/.test(trimmed)) {
    const legacy = Number.parseInt(trimmed, 10)
    return Number.isSafeInteger(legacy) && legacy > 0 ? legacy : undefined
  }
  try {
    const parsed = JSON.parse(trimmed) as { pid?: unknown }
    const pid = parsed?.pid
    return typeof pid === 'number' && Number.isSafeInteger(pid) && pid > 0 ? pid : undefined
  } catch {
    return undefined
  }
}

/**
 * Whether `pid` names a live process.
 *
 * `process.kill(pid, 0)` only probes: it throws `ESRCH` when no such process exists and
 * `EPERM` when one exists but belongs to another user — which is still alive, so only
 * `ESRCH` answers "dead" (audit S19). Our own PID is alive by definition.
 */
export function isProcessAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false
  if (pid === process.pid) return true
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as { code?: unknown } | undefined)?.code !== 'ESRCH'
  }
}

/**
 * Whether an existing lock file may be broken (audit S19).
 *
 * A lock is stale when it is older than {@link STORE_LOCK_STALE_MS}, **or** when it names
 * a PID that is not this process and no longer exists: a writer that crashed leaves its
 * lock behind, and waiting ten seconds for a dead PID to release it blocked every save
 * for no reason. A lock that vanished while we looked is not stale — the caller's next
 * creation attempt wins it.
 */
export function isLockStale(lockPath: string): boolean {
  let mtimeMs: number
  try {
    mtimeMs = statSync(lockPath).mtimeMs
  } catch {
    return false
  }
  if (Date.now() - mtimeMs > STORE_LOCK_STALE_MS) return true
  const pid = readLockPid(lockPath)
  return pid !== undefined && pid !== process.pid && !isProcessAlive(pid)
}

/** Sequence for lock tokens: unique per lock acquisition within this process. */
let lockTokenSeq = 0

/** A fresh token naming one lock acquisition, so a release never removes another writer's lock. */
function newLockToken(): string {
  lockTokenSeq += 1
  return `${process.pid}-${Date.now()}-${lockTokenSeq}-${Math.random().toString(36).slice(2)}`
}

/** The outcome of trying to take the store lock: either held (with its token) or not. */
export type LockAttempt = { acquired: true; token: string } | { acquired: false }

/**
 * The token a lock file carries, when it carries one.
 *
 * Every lock this build writes names `{ "pid": …, "createdAt": …, "token": … }`; the token
 * is what makes a release safe — a lock another writer took over must never be deleted by
 * the writer that lost it. A lock a legacy build wrote (a bare PID, or `{ pid, createdAt }`)
 * has no token.
 */
export function readLockToken(lockPath: string): string | undefined {
  let text: string
  try {
    text = readFileSync(lockPath, 'utf8')
  } catch {
    return undefined
  }
  try {
    const parsed = JSON.parse(text.trim()) as { token?: unknown }
    const token = parsed?.token
    return typeof token === 'string' && token.length > 0 ? token : undefined
  } catch {
    return undefined
  }
}

/** Create the lock exclusively, writing this process's identity and a unique token into it. */
function tryCreateLock(lock: string): LockAttempt {
  const token = newLockToken()
  let fd: number
  try {
    fd = openSync(lock, 'wx', FILE_MODE)
  } catch (error) {
    if ((error as { code?: unknown } | undefined)?.code === 'EEXIST') return { acquired: false }
    throw error
  }
  try {
    writeFileSync(fd, `${JSON.stringify({ pid: process.pid, createdAt: Date.now(), token })}\n`, 'utf8')
  } catch (error) {
    // An empty lock file names no writer and would block everyone until it went stale: drop
    // it again rather than leave an unusable lock behind.
    rmSync(lock, { force: true })
    throw error
  } finally {
    try { closeSync(fd) } catch { /* already closed */ }
  }
  return { acquired: true, token }
}

/**
 * Release a lock this writer acquired — but only while the lock still carries our token.
 *
 * Another writer may have taken over the lock (after breaking it as stale while a slow
 * `fn` held it); unlinking it then would delete a live writer's lock and let two writers
 * interleave their read-modify-write cycles.
 */
function releaseLock(lock: string, token: string): void {
  if (readLockToken(lock) !== token) return
  rmSync(lock, { force: true })
}

/** The guard file that serialises breaking a stale lock (`<store>.lock.reap`). */
function storeReapPath(lock: string): string {
  return `${lock}.reap`
}

/** Whether a reaper guard is old enough to be the guard a dead writer left behind. */
function isReapGuardStale(reap: string): boolean {
  try {
    return Date.now() - statSync(reap).mtimeMs > STORE_LOCK_STALE_MS
  } catch {
    return false
  }
}

/**
 * Break a lock whose writer is gone — without ever breaking a live writer's lock.
 *
 * Two writers can see the same dead writer's lock as stale in the same instant. If each
 * simply removed it, the second would remove the first's freshly created lock and the
 * entry that writer is in the middle of writing would be lost. So a break runs under a
 * guard file (`<lock>.reap`) that is created exclusively:
 *
 * - only the guard's holder may unlink the lock, and it looks at the lock again first — a
 *   lock a live writer has created in the meantime is not stale, and is left alone;
 * - having removed the stale lock, the guard's holder immediately tries to create its own
 *   lock before releasing the guard, so the break has a single winner;
 * - a guard that cannot be taken (`EEXIST`) means another writer is breaking the lock: the
 *   caller touches no lock and waits its turn. A guard older than
 *   {@link STORE_LOCK_STALE_MS} was left by a dead reaper; it is claimed atomically (the
 *   rename is the claim) by one writer, so two writers cannot both sweep it away.
 * @param lock path to the `<store>.lock` file
 * @returns our lock attempt when the break won the lock, `undefined` to wait and retry
 */
function breakStaleLock(lock: string): LockAttempt | undefined {
  const reap = storeReapPath(lock)
  let reapFd: number
  try {
    reapFd = openSync(reap, 'wx', FILE_MODE)
  } catch (error) {
    const code = (error as { code?: unknown } | undefined)?.code
    if (code !== 'EEXIST') throw error
    if (isReapGuardStale(reap)) {
      const abandoned = `${reap}.${newLockToken()}.stale`
      try {
        renameSync(reap, abandoned)
        rmSync(abandoned, { force: true })
      } catch { /* another writer took the guard first */ }
    }
    return undefined
  }
  try {
    // The guard is ours: the lock still has to be stale. Between the caller's look and this
    // point its writer may have released it and another live writer taken it.
    if (!isLockStale(lock)) return undefined
    rmSync(lock, { force: true })
    // Take the lock before letting the guard go: the removal and our creation are one step.
    const attempt = tryCreateLock(lock)
    return attempt.acquired ? attempt : undefined
  } finally {
    try { closeSync(reapFd) } catch { /* already closed */ }
    rmSync(reap, { force: true })
  }
}

/**
 * Run `fn` while holding the session store's lock, so two read-modify-write cycles
 * cannot interleave and wipe each other's entries.
 *
 * The lock is an exclusively created file (`<store>.lock`) beside the store: created
 * with `wx`, so only one writer wins; a second writer waits and breaks a lock whose
 * writer is gone ({@link isLockStale} — an old timestamp or a dead PID). The wait is
 * synchronous, because the public store API is; the background capture path uses
 * {@link withStoreLockAsync} instead so it never blocks the event loop. If the lock
 * cannot be taken at all — a directory we cannot write, or another live writer holding
 * it past the timeout — this throws, and the save reports `{ ok: false, error }`.
 */
function withStoreLock<T>(sessionId: string, env: NodeJS.ProcessEnv, fn: (file: string) => T): T {
  const file = checkpointsPath(sessionId, env)
  const dir = dirname(file)
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: DIR_MODE })
  const lock = storeLockPath(file)
  const token = acquireStoreLockSync(lock)
  try {
    return fn(file)
  } finally {
    releaseLock(lock, token)
  }
}

/**
 * Wait for (or win) the store lock synchronously; returns the token this writer holds it
 * under. A stale lock is broken through {@link breakStaleLock}, which only ever unlinks a
 * lock that is still stale while the reaper guard is held — never a fresh one another
 * writer just created.
 */
function acquireStoreLockSync(lock: string): string {
  const deadline = Date.now() + STORE_LOCK_TIMEOUT_MS
  for (;;) {
    const attempt = tryCreateLock(lock)
    if (attempt.acquired) return attempt.token
    if (isLockStale(lock)) {
      const broken = breakStaleLock(lock)
      if (broken?.acquired === true) return broken.token
    }
    if (Date.now() >= deadline) throw new Error(`the checkpoint store is locked by another writer (${lock})`)
    sleepSync(STORE_LOCK_RETRY_MS)
  }
}

/** The same wait as {@link acquireStoreLockSync}, yielding to the event loop between tries. */
async function acquireStoreLockAsync(lock: string): Promise<string> {
  const deadline = Date.now() + STORE_LOCK_TIMEOUT_MS
  for (;;) {
    const attempt = tryCreateLock(lock)
    if (attempt.acquired) return attempt.token
    if (isLockStale(lock)) {
      const broken = breakStaleLock(lock)
      if (broken?.acquired === true) return broken.token
    }
    if (Date.now() >= deadline) throw new Error(`the checkpoint store is locked by another writer (${lock})`)
    await new Promise<void>(resolve => { setTimeout(resolve, STORE_LOCK_RETRY_MS) })
  }
}

/**
 * The same lock, waited for asynchronously (audit S19).
 *
 * The background checkpoint capture is the one store writer that runs while the TUI is
 * live, and `Atomics.wait` froze the whole event loop for up to the lock timeout on every
 * contended save. Yielding with `setTimeout` keeps the UI responsive while still taking
 * the same lock file and breaking it under the same staleness rules.
 */
async function withStoreLockAsync<T>(
  sessionId: string,
  env: NodeJS.ProcessEnv,
  fn: (file: string) => T | Promise<T>,
): Promise<T> {
  const file = checkpointsPath(sessionId, env)
  const dir = dirname(file)
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: DIR_MODE })
  const lock = storeLockPath(file)
  const token = await acquireStoreLockAsync(lock)
  try {
    return await fn(file)
  } finally {
    releaseLock(lock, token)
  }
}

/** The first free `<store>.bak[.n]` name to move an unreadable store to. */
function corruptBackupPath(file: string): string {
  if (!existsSync(`${file}.bak`)) return `${file}.bak`
  for (let attempt = 1; attempt <= 100; attempt += 1) {
    const candidate = `${file}.bak.${attempt}`
    if (!existsSync(candidate)) return candidate
  }
  return `${file}.bak`
}

/** Move an unreadable store aside so the write that replaces it does not destroy it. */
function preserveCorruptStore(file: string): void {
  try {
    if (existsSync(file)) renameSync(file, corruptBackupPath(file))
  } catch { /* the write below reports its own failure */ }
}

let storeTempSeq = 0

/**
 * Write `text` to `target` atomically: a temporary file in the same directory, then a
 * rename over the target.
 *
 * The rename is atomic inside a directory, so a reader sees the old file or the new one
 * — never a half-written file — and a write that fails before the rename leaves the
 * previous file exactly as it was. The temporary file is removed on failure. Throws on
 * failure; callers that report instead of throwing catch it.
 */
function writeAtomic(target: string, text: string): void {
  storeTempSeq += 1
  const temp = `${target}.tmp-${process.pid}-${storeTempSeq}`
  try {
    writeFileSync(temp, text, { encoding: 'utf8', mode: FILE_MODE, flag: 'wx' })
    // `mode` only applies on creation: tighten a temp file a different umask left
    // readable by others, so the file the rename installs is private.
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

// ---------------------------------------------------------------------------
// Checkpoint tree pins (v0.5.3 B11)
// ---------------------------------------------------------------------------

/**
 * The private ref namespace whose refs keep stored checkpoint trees reachable.
 *
 * A snapshot tree is written to the repository's object store as loose objects
 * (`git write-tree`) that nothing in the repository points at: the store only keeps the
 * tree id string. `git gc` — default maintenance eventually, `--prune=now` immediately —
 * therefore prunes them, and a `/rewind` to that turn then fails because the tree is no
 * longer in the object store (review B11). Each live tree is pinned by a ref under this
 * namespace: `refs/dsh-tui/checkpoints/<safeSessionId>/<key>`. Refs outside
 * `refs/heads`, `refs/tags` and `refs/remotes` are never moved by `git push`, so the pins
 * stay local to the checkout that made the checkpoints.
 */
export const CHECKPOINT_PIN_REF_NAMESPACE = 'refs/dsh-tui/checkpoints'

/** Ref key of the tree captured for one turn. */
function checkpointTurnPinKey(turn: number): string {
  return `turn-${turn}`
}

/** Ref key of the pre-rewind (undo) tree recorded beside a turn. */
export function checkpointRewindPinKey(turn: number): string {
  return `turn-${turn}-rewind`
}

/** Ref key of the tree a staged `/rewind` marker still owes a restore to. */
const PENDING_TREE_PIN_KEY = 'pending-tree'
/**
 * Ref key of the tree a `/rewind 0` is restoring at this moment (re-audit H01).
 *
 * The restore target is the entry's `rewind` tree only until `saveRewindState` replaces it
 * with the pre-restore snapshot, so its long-term pin (`turn-<n>-rewind`) moves to the
 * snapshot before the checkout runs. Pinning the target under its own key for the duration
 * keeps both swap trees alive through the checkout and its cleanup — and keeps the target
 * reachable for recovery when the restore ends partially applied, where no store field names
 * it any more.
 */
export const RESTORE_TARGET_PIN_KEY = 'restore-target'
/**
 * Ref key of the pre-restore snapshot a `/rewind 0` pins until the swap record owns it
 * (Round-3 R05).
 *
 * `saveRewindState` moves the entry's long-term undo pin (`turn-<n>-rewind`) onto the
 * snapshot, but a save that cannot write its pin — or a restore that fails right after it —
 * would leave the displaced state reachable only through a pin that was moved or never
 * written. Pinning the snapshot under its own temporary key first lets the controller
 * verify both swap trees are reachable before the record is touched; the temporary pin is
 * released once the entry's own undo pin names the snapshot.
 */
export const RESTORE_SNAPSHOT_PIN_KEY = 'restore-snapshot'
/**
 * Ref key prefix of a durable partial-restore recovery reference (Round-3 R05).
 *
 * A `/rewind 0` that stops after writing some paths leaves the state it displaced recorded
 * as the entry's undo state, while the tree it was restoring — already partly written into
 * the working tree — is named by no store field any more. Keeping that tree reachable
 * needs a pin of its own that a later `/rewind 0` cannot claim: the temporary
 * {@link RESTORE_TARGET_PIN_KEY} is the *next* attempt's key, so the recovery reference
 * lives under `refs/dsh-tui/checkpoints/<session>/recovery-<unique>` and is retired only
 * once the tree is restored successfully or the session's store is gone.
 */
export const RECOVERY_PIN_KEY_PREFIX = 'recovery-'
/** Ref key of the recovery point a staged `/rewind` marker records. */
const PENDING_CURRENT_PIN_KEY = 'pending-current'

/**
 * The pin ref for one tree of `sessionId`'s checkpoint store:
 * `refs/dsh-tui/checkpoints/<safeSessionId>/<key>`.
 *
 * The session segment is sanitised the same way the store filename is, so a session id
 * with `/`, spaces or other ref-hostile characters still names one ref per session.
 */
export function checkpointPinRef(sessionId: string, key: string): string {
  const safe = String(sessionId ?? '').replace(/[^A-Za-z0-9._-]/g, '_')
  return `${CHECKPOINT_PIN_REF_NAMESPACE}/${safe.length > 0 ? safe : '_'}/${key}`
}

/** The tree-availability answer for one checkpoint tree. */
export interface CheckpointTreeAvailability {
  /** The check itself ran (the tree is present when `available` is true). */
  ok: boolean
  /** Whether `git cat-file -e <tree>^{tree}` found the tree object in the repository. */
  available: boolean
  error?: string
}

/**
 * The environment for a pin/unpin call, neutralised through the config listing; `undefined`
 * when the listing could not be trusted (fail closed — git is not run at all).
 */
function neutralEnvForPins(repoRoot: string, env: NodeJS.ProcessEnv): NodeJS.ProcessEnv | undefined {
  try {
    return neutralGitEnvSync(repoRoot, env)
  } catch {
    return undefined
  }
}

/**
 * Point `refs/dsh-tui/checkpoints/<session>/<key>` at `tree`, so `git gc` cannot prune the
 * tree object the checkpoint store names. Runs through the fail-closed neutraliser (so a
 * repository hook, `core.fsmonitor` or filter the agent wrote cannot run through
 * `git update-ref` — `update-ref` fires the `reference-transaction` hook). Never throws.
 */
export function pinCheckpointTree(
  repoRoot: string,
  sessionId: string,
  key: string,
  tree: string,
  env: NodeJS.ProcessEnv = process.env,
): SaveResult {
  try {
    if (typeof repoRoot !== 'string' || repoRoot.length === 0) return { ok: false, error: 'a pin needs a repository root' }
    if (typeof sessionId !== 'string' || sessionId.length === 0) return { ok: false, error: 'a pin needs a session id' }
    if (!isTreeId(tree)) return { ok: false, error: `not a git tree id: ${String(tree)}` }
    const result = gitCheckedSync(['update-ref', checkpointPinRef(sessionId, key), tree], repoRoot, env)
    if (!result.ok) return { ok: false, error: gitDetail(result.stderr, 'git update-ref failed') }
    return { ok: true }
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) }
  }
}

/** Drop one pin ref. A ref that is already gone is a no-op. Never throws. */
export function unpinCheckpointTree(
  repoRoot: string,
  sessionId: string,
  key: string,
  env: NodeJS.ProcessEnv = process.env,
): SaveResult {
  try {
    if (typeof repoRoot !== 'string' || repoRoot.length === 0) return { ok: false, error: 'a pin needs a repository root' }
    if (typeof sessionId !== 'string' || sessionId.length === 0) return { ok: false, error: 'a pin needs a session id' }
    const result = gitCheckedSync(['update-ref', '-d', checkpointPinRef(sessionId, key)], repoRoot, env)
    if (!result.ok) return { ok: false, error: gitDetail(result.stderr, 'git update-ref -d failed') }
    return { ok: true }
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) }
  }
}

/**
 * Drop every pin ref of `sessionId` in `repoRoot` — the session's store is gone entirely,
 * so no tree it named is owed a pin any more. Never throws.
 */
export function unpinSessionCheckpointTrees(
  repoRoot: string,
  sessionId: string,
  env: NodeJS.ProcessEnv = process.env,
): SaveResult {
  try {
    if (typeof repoRoot !== 'string' || repoRoot.length === 0) return { ok: false, error: 'a pin needs a repository root' }
    if (typeof sessionId !== 'string' || sessionId.length === 0) return { ok: false, error: 'a pin needs a session id' }
    const neutral = neutralEnvForPins(repoRoot, env)
    if (neutral === undefined) return { ok: false, error: 'cannot neutralise git configuration' }
    const prefix = `${checkpointPinRef(sessionId, '')}`
    const listed = gitWithNeutralSync(['for-each-ref', '--format=%(refname)', prefix], repoRoot, neutral)
    if (!listed.ok) return { ok: false, error: gitDetail(listed.stderr, 'git for-each-ref failed') }
    for (const line of listed.stdout.split('\n')) {
      const ref = line.trim()
      if (ref.length === 0 || !ref.startsWith(prefix)) continue
      gitWithNeutralSync(['update-ref', '-d', ref], repoRoot, neutral)
    }
    return { ok: true }
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) }
  }
}

/**
 * The tree one pin ref of `sessionId` points at, or `undefined` when the ref is absent,
 * unreadable, or names something that is not a git tree id.
 *
 * The controller verifies that a pin really holds the tree it thinks before it moves a swap
 * record past the state it replaces (Round-3 R05): a pin that silently failed to write
 * would otherwise leave a displaced tree reachable by nothing.
 */
export function readCheckpointPinTree(
  repoRoot: string,
  sessionId: string,
  key: string,
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  try {
    if (typeof repoRoot !== 'string' || repoRoot.length === 0) return undefined
    if (typeof sessionId !== 'string' || sessionId.length === 0) return undefined
    const result = gitCheckedSync(['rev-parse', '--verify', '--quiet', checkpointPinRef(sessionId, key)], repoRoot, env)
    const tree = result.ok ? result.stdout.trim() : ''
    return isTreeId(tree) ? tree : undefined
  } catch {
    return undefined
  }
}

/** One durable partial-restore recovery reference: the ref key and the tree it keeps. */
export interface RecoveryPin {
  key: string
  ref: string
  tree: string
}

/**
 * Every durable partial-restore recovery reference of `sessionId`, oldest first.
 *
 * Listed through the fail-closed neutraliser; an unreadable listing is reported as none, so
 * callers treat "cannot answer" as "nothing to retire" rather than deleting refs blindly.
 */
export function listRecoveryPins(
  repoRoot: string,
  sessionId: string,
  env: NodeJS.ProcessEnv = process.env,
): RecoveryPin[] {
  try {
    if (typeof repoRoot !== 'string' || repoRoot.length === 0) return []
    if (typeof sessionId !== 'string' || sessionId.length === 0) return []
    const neutral = neutralEnvForPins(repoRoot, env)
    if (neutral === undefined) return []
    // Listed by the session's directory: `for-each-ref` matches a pattern on whole path
    // components, so the `recovery-` key prefix is filtered here instead.
    const sessionPrefix = checkpointPinRef(sessionId, '')
    const listed = gitWithNeutralSync(['for-each-ref', '--format=%(refname) %(objectname)', sessionPrefix], repoRoot, neutral)
    if (!listed.ok) return []
    const pins: RecoveryPin[] = []
    for (const line of listed.stdout.split('\n')) {
      const trimmed = line.trim()
      const space = trimmed.indexOf(' ')
      if (space <= 0) continue
      const ref = trimmed.slice(0, space)
      const tree = trimmed.slice(space + 1).trim()
      if (!ref.startsWith(sessionPrefix) || !isTreeId(tree)) continue
      const key = ref.slice(sessionPrefix.length)
      if (key.startsWith(RECOVERY_PIN_KEY_PREFIX) && key.length > RECOVERY_PIN_KEY_PREFIX.length) {
        pins.push({ key, ref, tree })
      }
    }
    return pins
  } catch {
    return []
  }
}

/**
 * Pin a tree under a durable, unique recovery ref so it survives `git gc` for as long as the
 * store needs it, and a later `/rewind 0` cannot claim the same name (Round-3 R05).
 *
 * The key is `recovery-<time>-<random>` and is checked against existing refs before the pin
 * is written, so two partial restores of the same session never share a reference and the
 * temporary `restore-target` pin stays free for the next attempt.
 *
 * A recovery reference is what a partial-restore notice advertises as the way back to the
 * tree a failed restore stopped midway through, so the pin is read back after it is written
 * and reported as failed (its ref dropped again) unless the ref really names `tree`
 * (Round-4 T06): an advertised reference that does not exist is worse than none, because
 * `git gc` would prune the tree it claimed to keep. Never throws.
 */
export function pinRecoveryTree(
  repoRoot: string,
  sessionId: string,
  tree: string,
  env: NodeJS.ProcessEnv = process.env,
): { ok: boolean; key?: string; ref?: string; error?: string } {
  try {
    if (typeof repoRoot !== 'string' || repoRoot.length === 0) return { ok: false, error: 'a pin needs a repository root' }
    if (typeof sessionId !== 'string' || sessionId.length === 0) return { ok: false, error: 'a pin needs a session id' }
    if (!isTreeId(tree)) return { ok: false, error: `not a git tree id: ${String(tree)}` }
    const stamp = `${Date.now().toString(36)}-${randomBytes(4).toString('hex')}`
    for (let attempt = 0; attempt < 8; attempt += 1) {
      const key = `${RECOVERY_PIN_KEY_PREFIX}${stamp}${attempt === 0 ? '' : `-${attempt}`}`
      if (readCheckpointPinTree(repoRoot, sessionId, key, env) !== undefined) continue
      const pinned = pinCheckpointTree(repoRoot, sessionId, key, tree, env)
      if (!pinned.ok) return { ok: false, error: pinned.error }
      // Read the ref back: a pin that silently failed to write must not be advertised as the
      // way back to the tree (Round-4 T06). Its own ref is dropped again so a failed attempt
      // leaves nothing behind.
      if (readCheckpointPinTree(repoRoot, sessionId, key, env) !== tree) {
        unpinCheckpointTree(repoRoot, sessionId, key, env)
        return { ok: false, error: `could not verify the recovery ref ${checkpointPinRef(sessionId, key)}` }
      }
      return { ok: true, key, ref: checkpointPinRef(sessionId, key) }
    }
    return { ok: false, error: 'could not allocate a unique recovery ref' }
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) }
  }
}

/**
 * Retire every durable recovery reference that keeps `tree` reachable — the tree was
 * resolved: a restore of it finished, so the reference it needed is owed to nothing any
 * more. Recovery refs naming a different tree are left alone. Never throws.
 *
 * @returns the keys whose refs were dropped
 */
export function releaseRecoveryPinsForTree(
  repoRoot: string,
  sessionId: string,
  tree: string,
  env: NodeJS.ProcessEnv = process.env,
): string[] {
  const released: string[] = []
  try {
    if (!isTreeId(tree)) return released
    const neutral = neutralEnvForPins(repoRoot, env)
    if (neutral === undefined) return released
    for (const pin of listRecoveryPins(repoRoot, sessionId, env)) {
      if (pin.tree !== tree) continue
      if (gitWithNeutralSync(['update-ref', '-d', pin.ref], repoRoot, neutral).ok) released.push(pin.key)
    }
  } catch {
    return released
  }
  return released
}

/**
 * Whether `tree` is still in the repository's object store: `git cat-file -e
 * <tree>^{tree}` through the fail-closed neutraliser. `/rewind` asks this before forking
 * the session, so a tree `git gc` pruned refuses the rewind before anything moves instead
 * of failing after the fork (review B11).
 */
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
  if (result.neutraliseError === true || result.enoent === true) {
    return { ok: false, available: false, error: gitDetail(result.stderr, 'git could not be neutralised') }
  }
  return {
    ok: false,
    available: false,
    error: `git tree ${tree} is not in this repository any more (its objects were pruned) — the checkpoint cannot be restored`,
  }
}

/** What one checkpoint entry pins: its own tree, plus its undo tree when it has one. */
function entryPinPairs(entry: TurnCheckpoint): Array<{ key: string; tree: string }> {
  const pairs: Array<{ key: string; tree: string }> = []
  if (isTreeId(entry.tree)) pairs.push({ key: checkpointTurnPinKey(entry.turn), tree: entry.tree })
  if (entry.rewind !== undefined && isTreeId(entry.rewind.tree)) {
    pairs.push({ key: checkpointRewindPinKey(entry.turn), tree: entry.rewind.tree })
  }
  return pairs
}

/**
 * Pin every tree the given entries name, grouped by the work tree that holds the objects
 * so its configuration is neutralised once for the whole batch. Best effort: a pin that
 * cannot be written (no git, placeholder tree id, untrusted config) never fails the save
 * that asked for it — the pre-fork availability check is what reports a pruned tree.
 */
function pinEntryTrees(sessionId: string, entries: readonly TurnCheckpoint[], env: NodeJS.ProcessEnv): void {
  const byRoot = new Map<string, Array<{ key: string; tree: string }>>()
  for (const entry of entries) {
    const root = entry.repoRoot
    const pairs = entryPinPairs(entry)
    if (typeof root !== 'string' || root.length === 0 || pairs.length === 0) continue
    const list = byRoot.get(root)
    if (list === undefined) byRoot.set(root, pairs)
    else list.push(...pairs)
  }
  for (const [root, pairs] of byRoot) {
    const neutral = neutralEnvForPins(root, env)
    if (neutral === undefined) continue
    for (const pair of pairs) {
      gitWithNeutralSync(['update-ref', checkpointPinRef(sessionId, pair.key), pair.tree], root, neutral)
    }
  }
}

/**
 * Release the pins of entries that left the store (the 50-turn cap, a prune past the target
 * turn): every key the entry could hold is deleted, whether or not the entry names a
 * work tree — the fallback root is the one the surviving entries live in.
 */
function unpinEntryTrees(
  sessionId: string,
  entries: readonly TurnCheckpoint[],
  fallbackRepoRoot: string | undefined,
  env: NodeJS.ProcessEnv,
): void {
  const byRoot = new Map<string, string[]>()
  for (const entry of entries) {
    const root = typeof entry.repoRoot === 'string' && entry.repoRoot.length > 0 ? entry.repoRoot : fallbackRepoRoot
    if (typeof root !== 'string' || root.length === 0) continue
    const keys = [checkpointTurnPinKey(entry.turn), checkpointRewindPinKey(entry.turn)]
    const list = byRoot.get(root)
    if (list === undefined) byRoot.set(root, keys)
    else list.push(...keys)
  }
  for (const [root, keys] of byRoot) {
    const neutral = neutralEnvForPins(root, env)
    if (neutral === undefined) continue
    for (const key of keys) {
      gitWithNeutralSync(['update-ref', '-d', checkpointPinRef(sessionId, key)], root, neutral)
    }
  }
}

/** Pin the two trees a staged `/rewind` marker names. */
function pinPendingRewindTrees(sessionId: string, pending: PendingRewindRecord, env: NodeJS.ProcessEnv): void {
  const neutral = neutralEnvForPins(pending.repoRoot, env)
  if (neutral === undefined) return
  gitWithNeutralSync(['update-ref', checkpointPinRef(sessionId, PENDING_TREE_PIN_KEY), pending.tree], pending.repoRoot, neutral)
  gitWithNeutralSync(['update-ref', checkpointPinRef(sessionId, PENDING_CURRENT_PIN_KEY), pending.currentTree], pending.repoRoot, neutral)
}

/** Release the two pins of a staged `/rewind` marker that has been cleared. */
function unpinPendingRewindTrees(sessionId: string, pending: PendingRewindRecord, env: NodeJS.ProcessEnv): void {
  const neutral = neutralEnvForPins(pending.repoRoot, env)
  if (neutral === undefined) return
  gitWithNeutralSync(['update-ref', '-d', checkpointPinRef(sessionId, PENDING_TREE_PIN_KEY)], pending.repoRoot, neutral)
  gitWithNeutralSync(['update-ref', '-d', checkpointPinRef(sessionId, PENDING_CURRENT_PIN_KEY)], pending.repoRoot, neutral)
}

/**
 * Write one session's checkpoint list atomically as a versioned envelope (see
 * {@link writeAtomic} and {@link CHECKPOINT_STORE_VERSION}).
 *
 * A staged `/rewind` marker lives in its own sidecar ({@link pendingRewindPath}); the
 * optional `pendingRewind` argument only carries a marker an earlier build wrote inside
 * the envelope through this rewrite, so a legacy inline marker is never dropped by an
 * ordinary save. The field is omitted when there is none, so a store that never staged a
 * rewind keeps the exact shape it wrote before it existed.
 */
function writeStore(file: string, kept: readonly TurnCheckpoint[], pendingRewind?: PendingRewindRecord): SaveResult {
  try {
    writeAtomic(file, `${JSON.stringify({
      version: CHECKPOINT_STORE_VERSION,
      entries: kept,
      ...(pendingRewind === undefined ? {} : { pendingRewind }),
    }, null, 2)}\n`)
    return { ok: true }
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) }
  }
}

/**
 * The entries the 50-turn cap keeps, and the highest turn it dropped.
 *
 * The dropped turn is remembered in the sidecar so a later `/rewind` aimed past the cap
 * can say so instead of blaming the TUI session's start (audit B15).
 */
function applyCap(sorted: readonly TurnCheckpoint[]): { kept: TurnCheckpoint[]; droppedThrough?: number } {
  if (sorted.length <= MAX_CHECKPOINTS_PER_SESSION) return { kept: [...sorted] }
  const cut = sorted.length - MAX_CHECKPOINTS_PER_SESSION
  const dropped = sorted.slice(0, cut)
  const highest = dropped.reduce((max, entry) => Math.max(max, entry.turn), 0)
  return { kept: sorted.slice(cut), ...(highest > 0 ? { droppedThrough: highest } : {}) }
}

/**
 * Add a checkpoint to its session's store: a second checkpoint for the same turn
 * replaces its tree and time, the list is kept in turn order and capped at
 * {@link MAX_CHECKPOINTS_PER_SESSION} (oldest dropped). Never throws.
 *
 * A re-capture keeps what only the earlier entry knew: the `turn/end` `seq` (the
 * fork point) when the new report carries none, and any recorded pre-rewind state.
 * The whole read-modify-write runs under the store lock and lands through an atomic
 * rename, so a concurrent writer cannot interleave with it.
 */
export function saveCheckpoint(checkpoint: TurnCheckpoint, env: NodeJS.ProcessEnv = process.env): SaveResult {
  try {
    return withStoreLock(checkpoint.sessionId, env, file => writeCheckpoint(checkpoint, env, file))
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) }
  }
}

/**
 * The same save, waited for without blocking the event loop: the background `turn/end`
 * capture runs while the TUI is live, so its lock wait yields instead of freezing the
 * UI (audit S19).
 */
export async function saveCheckpointAsync(checkpoint: TurnCheckpoint, env: NodeJS.ProcessEnv = process.env): Promise<SaveResult> {
  try {
    return await withStoreLockAsync(checkpoint.sessionId, env, file => writeCheckpoint(checkpoint, env, file))
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) }
  }
}

/** The body of a checkpoint save, run while the store lock is held. */
function writeCheckpoint(checkpoint: TurnCheckpoint, env: NodeJS.ProcessEnv, file: string): SaveResult {
  const { entries: all, corrupt, unsupportedVersion, pendingRewind } = readStore(checkpoint.sessionId, env)
  // A store a newer build wrote is neither read nor rewritten: refusing leaves it
  // exactly as it is instead of replacing (or backing up) something we do not understand.
  if (unsupportedVersion !== undefined) return { ok: false, error: unsupportedStoreError(unsupportedVersion) }
  if (corrupt) preserveCorruptStore(file)
  const prior = all.find(entry => entry.turn === checkpoint.turn)
  const merged: TurnCheckpoint = {
    ...checkpoint,
    ...(checkpoint.seq === undefined && prior?.seq !== undefined ? { seq: prior.seq } : {}),
    // A re-capture that did not report its work tree keeps the one the turn was first
    // captured in, just like `seq`.
    ...(checkpoint.repoRoot === undefined && prior?.repoRoot !== undefined ? { repoRoot: prior.repoRoot } : {}),
    // Same for the exclude patterns the turn was first captured with (audit S10): a
    // re-capture that reports none must not forget what that turn ignored.
    ...(checkpoint.infoExclude === undefined && prior?.infoExclude !== undefined ? { infoExclude: prior.infoExclude } : {}),
    ...(checkpoint.rewind === undefined && prior?.rewind !== undefined ? { rewind: prior.rewind } : {}),
  }
  const kept = all.filter(entry => entry.turn !== checkpoint.turn)
  kept.push(merged)
  kept.sort((left, right) => left.turn - right.turn)
  const { kept: trimmed, droppedThrough } = applyCap(kept)
  // A staged `/rewind` in this store survives an unrelated capture: the marker is the
  // only record that a restore is owed, so a background `turn/end` save must carry it on.
  const result = writeStore(file, trimmed, pendingRewind)
  if (!result.ok) return result
  // Pin the saved trees so `git gc` cannot prune the objects the store names, and release
  // the pins of any turn the cap just dropped (v0.5.3 B11). Best effort: a pin that
  // cannot be written never fails the capture.
  pinEntryTrees(checkpoint.sessionId, [merged], env)
  const keptTurns = new Set(trimmed.map(entry => entry.turn))
  const evicted = all.filter(entry => !keptTurns.has(entry.turn))
  if (evicted.length > 0) unpinEntryTrees(checkpoint.sessionId, evicted, merged.repoRoot, env)
  // This capture succeeded: a failure recorded for the turn no longer applies, and
  // any turn the cap just dropped is remembered so `/rewind` can name the cap.
  forgetFailure(checkpoint.sessionId, checkpoint.turn)
  const meta = readMeta(checkpoint.sessionId, env)
  const through = Math.max(meta.droppedThrough ?? 0, droppedThrough ?? 0)
  const next: StoreMeta = {
    ...(through > 0 ? { droppedThrough: through } : {}),
    failures: meta.failures.filter(entry => entry.turn !== checkpoint.turn),
  }
  if (!sameMeta(meta, next)) writeMeta(checkpoint.sessionId, env, next)
  return { ok: true }
}

/**
 * Record the working tree a `/rewind` left behind on the session's checkpoint for
 * `turn` — beside its `tree`/`seq`, never replacing them.
 *
 * The entry keeps describing the state *after* `turn` (so a later `/rewind` still
 * targets it); the pre-rewind tree lives in its `rewind` field and is what
 * `/rewind 0` restores. When the turn has no checkpoint yet (a session that was
 * never captured for it) the snapshot itself becomes that turn's checkpoint.
 *
 * `repoRoot` is the work tree the snapshot was taken in, recorded so `/rewind 0` can
 * refuse to restore that tree inside a different worktree of the same repository.
 *
 * `infoExclude` is the repository's own `.git/info/exclude` patterns at the moment of the
 * snapshot (audit S10): a later `/rewind 0` restores this tree, and the patterns are what
 * tell that restore which files this state had ignored.
 */
export function saveRewindState(
  sessionId: string,
  turn: number,
  tree: string,
  env: NodeJS.ProcessEnv = process.env,
  now: () => number = Date.now,
  repoRoot?: string,
  infoExclude?: string,
): SaveResult {
  try {
    // `turn` is never rounded: the entry this records is keyed by the exact turn number,
    // so a fractional or unsafe value is refused rather than filed under a floored one.
    const at = turn
    if (!isTreeId(tree) || !Number.isSafeInteger(at) || at < 1) return { ok: false, error: 'a rewind state needs a turn and a tree id' }
    const root = typeof repoRoot === 'string' && repoRoot.length > 0 ? canonicalRoot(repoRoot) : undefined
    const exclude = typeof infoExclude === 'string' && infoExclude.length > 0 ? infoExclude : undefined
    return withStoreLock(sessionId, env, (file) => {
      const { entries: all, corrupt, unsupportedVersion, pendingRewind } = readStore(sessionId, env)
      if (unsupportedVersion !== undefined) return { ok: false, error: unsupportedStoreError(unsupportedVersion) }
      if (corrupt) preserveCorruptStore(file)
      const prior = all.find(entry => entry.turn === at)
      const rewind: RewindState = {
        tree,
        createdAt: now(),
        ...(root === undefined ? {} : { repoRoot: root }),
        ...(exclude === undefined ? {} : { infoExclude: exclude }),
      }
      const kept = all.filter(entry => entry.turn !== at)
      kept.push(prior === undefined
        ? {
            sessionId,
            turn: at,
            tree,
            createdAt: rewind.createdAt,
            ...(root === undefined ? {} : { repoRoot: root }),
            ...(exclude === undefined ? {} : { infoExclude: exclude }),
            rewind,
          }
        : { ...prior, rewind })
      kept.sort((left, right) => left.turn - right.turn)
      const { kept: trimmed, droppedThrough } = applyCap(kept)
      const result = writeStore(file, trimmed, pendingRewind)
      if (!result.ok) return result
      // The undo tree is what `/rewind 0` restores, so it is pinned like a checkpoint tree
      // (and the entry's own tree re-pinned in case it was never pinned): a `git gc` run
      // after the rewind must not prune the state the rewind left behind (v0.5.3 B11).
      const updated = trimmed.find(entry => entry.turn === at)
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
    })
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) }
  }
}

/**
 * Take back the undo state {@link saveRewindState} recorded on `turn`'s checkpoint
 * (re-audit M02).
 *
 * `/rewind 0` records its pre-restore snapshot before a single file is written, so a refused
 * restore has to restore the record it displaced (review S05). With no earlier undo state
 * there is nothing to put back, and leaving the snapshot in place is not neutral either: the
 * snapshot the refusal recorded is *not* the state the retry would then restore — an ignored
 * file is absent from the snapshot a capture built, so the retry restored an empty tree and
 * reported success. This is the exact inverse of the field `saveRewindState` set: the
 * `rewind` field is dropped, the `turn` entry goes with it when the save was what created it,
 * and its pin is released in both cases.
 */
export function clearRewindState(
  sessionId: string,
  turn: number,
  env: NodeJS.ProcessEnv = process.env,
): SaveResult {
  try {
    const at = turn
    if (!Number.isSafeInteger(at) || at < 1) return { ok: false, error: 'a rewind state needs a turn' }
    return withStoreLock(sessionId, env, (file) => {
      const { entries: all, corrupt, unsupportedVersion, pendingRewind } = readStore(sessionId, env)
      if (unsupportedVersion !== undefined) return { ok: false, error: unsupportedStoreError(unsupportedVersion) }
      if (corrupt) preserveCorruptStore(file)
      const prior = all.find(entry => entry.turn === at)
      if (prior === undefined || prior.rewind === undefined) return { ok: true }
      // A turn with no checkpoint of its own gets one from `saveRewindState`, whose `tree`
      // *is* the snapshot: that entry is the undo record, so it goes too. An entry with a
      // tree of its own keeps it and only loses the `rewind` field.
      const createdBySave = prior.tree === prior.rewind.tree && prior.createdAt === prior.rewind.createdAt
      const kept = all.filter(entry => entry.turn !== at)
      if (!createdBySave) {
        const { rewind: _dropped, ...rest } = prior
        kept.push(rest as TurnCheckpoint)
      }
      kept.sort((left, right) => left.turn - right.turn)
      const { kept: trimmed, droppedThrough } = applyCap(kept)
      const result = writeStore(file, trimmed, pendingRewind)
      if (!result.ok) return result
      if (createdBySave) unpinEntryTrees(sessionId, [prior], prior.repoRoot, env)
      else {
        const root = prior.repoRoot
        if (typeof root === 'string' && root.length > 0) {
          unpinCheckpointTree(root, sessionId, checkpointRewindPinKey(at), env)
        }
      }
      if (droppedThrough !== undefined) {
        const meta = readMeta(sessionId, env)
        const next: StoreMeta = { ...meta, droppedThrough: Math.max(meta.droppedThrough ?? 0, droppedThrough) }
        if (!sameMeta(meta, next)) writeMeta(sessionId, env, next)
      }
      return { ok: true }
    })
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) }
  }
}

/**
 * Capture a turn's working-tree snapshot and record it. Returns `{ ok: false }`
 * with a reason when the directory is not a git work tree, `git` is unavailable,
 * or the store cannot be written — a turn never fails over this.
 *
 * A directory that is not a git work tree is skipped silently: the result is
 * `{ ok: false, skipped: true }` and **nothing is recorded**, because nothing about that
 * capture went wrong — `/rewind` there rewinds the conversation alone. Any other failure
 * (a missing or timed-out git, a corrupt `.git` or index, an unwritable store) is
 * recorded in memory and, when the store is writable, in the sidecar, so a
 * later `/rewind` aimed at this turn can name the reason instead of blaming the day the
 * TUI session started (audit B15). A successful capture clears that record.
 *
 * `input.signal` cancels a capture in flight: the running git child is killed, the
 * result is `{ ok: false, aborted: true }`, and the cancellation is recorded as the
 * turn's reason (audit S13).
 */
export async function captureTurnCheckpoint(input: CaptureInput): Promise<CheckpointResult> {
  const sessionId = input.sessionId
  if (typeof sessionId !== 'string' || sessionId.length === 0) return { ok: false, error: 'sessionId must not be empty' }
  const turn = input.turn
  if (!Number.isSafeInteger(turn) || turn < 1) return { ok: false, error: 'turn must be a positive integer' }
  const env = input.env ?? process.env
  const snapshot = await snapshotWorkingTree(input.cwd, input.signal === undefined ? {} : { signal: input.signal })
  const now = input.now ?? Date.now
  if (snapshot.aborted === true) {
    // Cancelled by the caller (the session closed or was replaced while git was
    // running): the turn has no checkpoint, and the reason is recorded so `/rewind`
    // names the cancellation instead of guessing (audit S13).
    await recordCaptureFailureAsync(sessionId, turn, ABORTED_CAPTURE, env, now)
    return { ok: false, aborted: true, error: ABORTED_CAPTURE }
  }
  if (snapshot.notGitWorkTree === true) {
    // Not a git work tree: there is nothing to snapshot here, and that is not a failure.
    // No capture failure is recorded (a sidecar under the state directory would claim the
    // capture went wrong and would outlive the session), and callers stay silent about
    // it — `/rewind` adapts to the directory by rewinding the conversation alone.
    return { ok: false, skipped: true, error: snapshotFailure(input.cwd, snapshot) }
  }
  if (snapshot.tree === undefined) {
    const error = snapshotFailure(input.cwd, snapshot)
    await recordCaptureFailureAsync(sessionId, turn, error, env, now)
    return { ok: false, error }
  }
  const tree = snapshot.tree
  const checkpoint: TurnCheckpoint = {
    sessionId,
    turn,
    // The event's `seq` is stored verbatim: never truncated, so a fractional or negative
    // value reaches `/rewind` as recorded and is refused as unreplayable there.
    ...(typeof input.seq === 'number' && Number.isFinite(input.seq) ? { seq: input.seq } : {}),
    tree,
    createdAt: now(),
    ...(snapshot.repoRoot === undefined ? {} : { repoRoot: snapshot.repoRoot }),
    ...(snapshot.infoExclude === undefined ? {} : { infoExclude: snapshot.infoExclude }),
  }
  // The capture runs in the background while the TUI is live: taking the store lock
  // asynchronously keeps a contended save from freezing the event loop (audit S19).
  const saved = await saveCheckpointAsync(checkpoint, env)
  if (!saved.ok) {
    const error = saved.error ?? 'could not write the checkpoint store'
    await recordCaptureFailureAsync(sessionId, turn, error, env, now)
    return { ok: false, error }
  }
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
  const turn = input.turn
  const existing = Number.isSafeInteger(turn) && turn >= 1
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
    return withStoreLock(sessionId, env, (file) => {
      const { entries: existing, corrupt, unsupportedVersion, pendingRewind } = readStore(sessionId, env)
      if (unsupportedVersion !== undefined) return { ok: false, error: unsupportedStoreError(unsupportedVersion) }
      if (corrupt) preserveCorruptStore(file)
      const kept = existing.filter(entry => entry.turn <= maxTurn)
      // A turn past the cut no longer exists in the child, so a failure recorded for it
      // has nothing left to explain; entries at or before the cut keep their record.
      const meta = readMeta(sessionId, env)
      const failures = meta.failures.filter(entry => entry.turn <= maxTurn)
      const metaChanged = failures.length !== meta.failures.length
      forgetFailuresAbove(sessionId, maxTurn)
      if (kept.length === existing.length) {
        if (metaChanged) writeMeta(sessionId, env, { ...meta, failures })
        return { ok: true }
      }
      const removedEntries = existing.filter(entry => entry.turn > maxTurn)
      const fallbackRoot = kept.find(entry => entry.repoRoot !== undefined)?.repoRoot
        ?? removedEntries.find(entry => entry.repoRoot !== undefined)?.repoRoot
      // A pruned-away store is removed outright — unless it carries a marker an earlier
      // build wrote inside the envelope, which is the record of a restore this session
      // owes, not a checkpoint. Deleting the file would lose it; an empty entry list beside
      // that marker is a valid store. (A marker in the sidecar is a separate file and
      // survives the store being pruned away.)
      if (kept.length === 0 && pendingRewind === undefined) {
        rmSync(file, { force: true })
        // No checkpoint of this session is owed a pin any more: drop every pin ref it
        // holds, whatever keys the entries had (v0.5.3 B11).
        if (fallbackRoot !== undefined) unpinSessionCheckpointTrees(fallbackRoot, sessionId, env)
      } else {
        const result = writeStore(file, kept, pendingRewind)
        if (!result.ok) return result
        if (pendingRewind !== undefined) pinPendingRewindTrees(sessionId, pendingRewind, env)
      }
      // The pruned turns are gone from the child: their trees need no pin any more.
      if (removedEntries.length > 0) unpinEntryTrees(sessionId, removedEntries, fallbackRoot, env)
      if (metaChanged) writeMeta(sessionId, env, { ...meta, failures })
      return { ok: true }
    })
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) }
  }
}

/**
 * Stage a `/rewind` on `sessionId`: the record that this session's working tree still has
 * to be restored to `record.tree`, with `record.currentTree` as the recovery point if the
 * restore has to be undone.
 *
 * Written before the restore runs, so a process that dies mid-rewind leaves the marker
 * behind for the next session that opens the child to finish (or report) the job. The
 * marker lives in its own `0600` sidecar ({@link pendingRewindPath}), written atomically
 * under the same store lock, so it is either fully there or not there at all — and a
 * checkpoint save from a build that has never heard of the marker rewrites only
 * `<session>.json` and cannot drop it. `sessionId` is the child session the marker belongs
 * to; `record.childSessionId` is not required to match it, but both are non-empty.
 *
 * Refuses a malformed record — a non-hex tree id or an empty repository root — instead of
 * staging something a recovery could act on wrongly, and refuses while the store belongs
 * to a newer build. Never throws.
 */
export function savePendingRewind(
  sessionId: string,
  record: PendingRewindRecord,
  env: NodeJS.ProcessEnv = process.env,
): SaveResult {
  try {
    if (typeof sessionId !== 'string' || sessionId.length === 0) {
      return { ok: false, error: 'a pending rewind needs a session id' }
    }
    const validated = parsePendingRewind(record)
    if (validated === undefined) {
      return { ok: false, error: 'a pending rewind needs valid tree ids and a repository root' }
    }
    return withStoreLock(sessionId, env, () => {
      const { unsupportedVersion } = readStore(sessionId, env)
      if (unsupportedVersion !== undefined) return { ok: false, error: unsupportedStoreError(unsupportedVersion) }
      const written = writePendingRewindSidecar(sessionId, env, validated)
      if (!written.ok) return written
      // A staged marker names two trees a crash recovery will restore (the target and the
      // recovery point): pin both, so a `git gc` before the next launch cannot prune the
      // state the rewind still owes (v0.5.3 B11).
      pinPendingRewindTrees(sessionId, validated, env)
      return written
    })
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) }
  }
}

/**
 * The staged `/rewind` on `sessionId`, when there is a valid one.
 *
 * The sidecar wins; a marker an earlier build wrote inside the store envelope
 * (`<session>.json`'s `pendingRewind` field) still reads, so an upgraded TUI finishes a
 * rewind that was staged before the upgrade. `undefined` for a missing, corrupt or
 * newer-build store, and for a marker whose tree ids or repository root do not validate:
 * a recovery decides whether to restore from this record, and a record it cannot trust is
 * no record at all.
 */
export function loadPendingRewind(sessionId: string, env: NodeJS.ProcessEnv = process.env): PendingRewindRecord | undefined {
  const sidecar = readPendingRewindSidecar(sessionId, env)
  if (sidecar !== undefined) return sidecar
  return readStore(sessionId, env).pendingRewind
}

/**
 * Drop the staged `/rewind` marker for `sessionId` — the restore it recorded has been
 * completed (or the rewind was abandoned).
 *
 * Only the marker goes: every checkpoint entry stays exactly as it was. The sidecar is
 * removed, and a legacy marker inside the store envelope is cleared out of it (a store
 * left holding nothing but that marker is removed, as any empty store is). A store written
 * by a newer build is left untouched and the clear refuses. Never throws.
 */
export function clearPendingRewind(sessionId: string, env: NodeJS.ProcessEnv = process.env): SaveResult {
  try {
    if (typeof sessionId !== 'string' || sessionId.length === 0) {
      return { ok: false, error: 'a pending rewind needs a session id' }
    }
    return withStoreLock(sessionId, env, (file) => {
      const { entries, corrupt, unsupportedVersion, pendingRewind } = readStore(sessionId, env)
      if (unsupportedVersion !== undefined) return { ok: false, error: unsupportedStoreError(unsupportedVersion) }
      const sidecar = pendingRewindPath(sessionId, env)
      const hadSidecar = existsSync(sidecar)
      if (!hadSidecar && pendingRewind === undefined) return { ok: true }
      // The marker's own two trees were pinned when it was staged: read the record now,
      // while it still exists, so its pins can be released with it.
      const staged = (hadSidecar ? readPendingRewindSidecar(sessionId, env) : undefined) ?? pendingRewind
      if (hadSidecar) rmSync(sidecar, { force: true })
      if (pendingRewind === undefined) {
        if (staged !== undefined) unpinPendingRewindTrees(sessionId, staged, env)
        return { ok: true }
      }
      // A marker written inside the store by an earlier build: drop it from the envelope
      // the same way an ordinary clear did, keeping every entry.
      if (corrupt) preserveCorruptStore(file)
      if (entries.length === 0) {
        rmSync(file, { force: true })
        // The store is gone entirely: release the marker's pins and any pin the removed
        // entries held (v0.5.3 B11).
        if (staged !== undefined) unpinPendingRewindTrees(sessionId, staged, env)
        if (staged !== undefined) unpinSessionCheckpointTrees(staged.repoRoot, sessionId, env)
        return { ok: true }
      }
      const result = writeStore(file, entries)
      if (staged !== undefined) unpinPendingRewindTrees(sessionId, staged, env)
      return result
    })
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) }
  }
}

interface GitRun {
  ok: boolean
  stdout: string
  stderr: string
}

/** Default stdout cap for a git call that is not a path listing. */
const GIT_DEFAULT_MAX_BYTES = 16 * 1024 * 1024

/** Whether an `execFile` failure is stdout that outgrew its cap rather than a git error. */
function isMaxBufferError(error: unknown): boolean {
  if (error === null || typeof error !== 'object') return false
  const code = (error as { code?: unknown }).code
  if (code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') return true
  const message = error instanceof Error ? error.message : ''
  return /maxBuffer/i.test(message)
}

/** Longest git failure text kept inside a checkpoint notice or a `/rewind` refusal. */
const GIT_DETAIL_MAX_CHARS = 200

/**
 * One git failure as a single readable line.
 *
 * Git says what went wrong on stderr in as many lines as it likes — a single corrupt
 * loose object prints five of them (`error: inflate: …`, `error: unable to unpack …`,
 * `fatal: loose object … is corrupt`) — and those strings end up inside notices and
 * refusals (`checkpoint not recorded for turn N: …`, `could not snapshot the working
 * tree: …`), where a blob of several lines is unreadable. Keep the first non-empty
 * line, collapse its whitespace and cap its length (audit B25).
 *
 * @param text git's stderr (or anything else that may span lines).
 * @param fallback what to say when `text` holds no visible line.
 */
export function gitDetail(text: string | undefined, fallback: string): string {
  for (const raw of String(text ?? '').split(/\r?\n/)) {
    const line = raw.replace(/\s+/g, ' ').trim()
    if (line.length === 0) continue
    return line.length > GIT_DETAIL_MAX_CHARS ? `${line.slice(0, GIT_DETAIL_MAX_CHARS - 1).trimEnd()}…` : line
  }
  return fallback
}

/**
 * One-line failure text for a git step: `label: <detail>` — except when the step never ran
 * because the repository configuration could not be neutralised (`result.neutraliseError`).
 * The neutraliser's own message (`cannot neutralise git configuration: …`) is then the whole
 * truth; prefixing it with the command that was never started (`git rev-parse
 * --show-toplevel: …`) points the reader at the wrong failure.
 */
function gitStepError(label: string, result: GitRunCode, fallback = 'failed'): string {
  const detail = gitDetail(result.stderr, fallback)
  return result.neutraliseError === true ? detail : `${label}: ${detail}`
}

/**
 * Run `git` as given (no neutralising config args), keeping stdout verbatim, the
 * exit code and why it failed. Callers that touch the worktree go through
 * {@link gitChecked} instead, so repository config cannot run a command.
 */
function rawGitChecked(args: string[], cwd: string, env: NodeJS.ProcessEnv, options: GitRunOptions = {}): Promise<GitRunCode> {
  const maxBuffer = typeof options.maxBuffer === 'number' && options.maxBuffer > 0 ? options.maxBuffer : GIT_DEFAULT_MAX_BYTES
  const signal = options.signal
  if (signal?.aborted === true) {
    return Promise.resolve({ ok: false, code: null, stdout: '', stderr: ABORTED_CAPTURE, aborted: true })
  }
  return new Promise((resolve) => {
    try {
      execFile('git', ['-C', cwd, ...args], {
        cwd,
        env,
        timeout: GIT_TIMEOUT_MS,
        maxBuffer,
        // Node kills the child when the signal fires and reports `AbortError`.
        ...(signal === undefined ? {} : { signal }),
      }, (error, stdout, stderr) => {
        const out = String(stdout ?? '')
        const err = String(stderr ?? '')
        if (error !== null) {
          if (isAbortError(error) || signal?.aborted === true) {
            // Our own signal fired: the caller cancelled, git did not fail.
            resolve({ ok: false, code: null, stdout: out, stderr: ABORTED_CAPTURE, aborted: true })
            return
          }
          if (isMaxBufferError(error)) {
            // Not a git failure: the output did not fit. Say so, so a caller never
            // reports it as a missing object or a failed command.
            resolve({ ok: false, code: null, stdout: out, stderr: err, overflow: true })
            return
          }
          const rawCode = (error as { code?: unknown }).code
          if (rawCode === 'ENOENT') {
            // There is no `git` binary on PATH: nothing to snapshot, and not a git
            // failure either — a host without git must not warn on every turn.
            resolve({ ok: false, code: null, stdout: out, stderr: err.length > 0 ? err : error.message, enoent: true })
            return
          }
          const code = typeof rawCode === 'number' ? rawCode : null
          resolve({ ok: false, code, stdout: out, stderr: err.length > 0 ? err : error.message })
          return
        }
        resolve({ ok: true, code: 0, stdout: out, stderr: err })
      })
    } catch (error) {
      const code = (error as { code?: unknown } | undefined)?.code
      resolve({
        ok: false,
        code: null,
        stdout: '',
        stderr: error instanceof Error ? error.message : String(error),
        ...(code === 'ENOENT' ? { enoent: true } : {}),
      })
    }
  })
}

function isTreeId(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-f]{40,64}$/.test(value)
}

export type TreePathsResult =
  | { ok: true; paths: string[] }
  | { ok: false; error: string }

/**
 * The paths a git tree holds (`git ls-tree -r --full-tree --name-only`), saying why
 * it could not be listed.
 *
 * `--full-tree` makes every path relative to the repository root, so the listing is
 * the whole repository's tree even when `cwd` is a subdirectory. The listing gets
 * {@link GIT_LISTING_MAX_BYTES} instead of the default cap (an `ls-tree` on a large
 * repository is exactly the call that outgrows it), and an overflow is reported as
 * an overflow — never as a missing tree, which would send the user hunting for an
 * object that is right there.
 */
export async function gitTreePathsResult(cwd: string, tree: string, options: GitRunOptions = {}): Promise<TreePathsResult> {
  if (typeof cwd !== 'string' || cwd.length === 0) return { ok: false, error: 'cwd must not be empty' }
  if (!isTreeId(tree)) return { ok: false, error: `not a git tree id: ${String(tree)}` }
  const root = (await gitRepoRoot(cwd)) ?? cwd
  const maxBytes = options.maxBuffer ?? GIT_LISTING_MAX_BYTES
  const result = await gitChecked(['ls-tree', '-r', '-z', '--full-tree', '--name-only', tree], root, cleanGitEnv(), { maxBuffer: maxBytes })
  if (result.ok) return { ok: true, paths: result.stdout.split('\0').filter(entry => entry.length > 0) }
  if (result.overflow === true) {
    return {
      ok: false,
      error: `listing the paths of tree ${tree} exceeded ${maxBytes} bytes — the repository is too large to list in one call`,
    }
  }
  return { ok: false, error: gitStepError(`git ls-tree could not list tree ${tree}`, result) }
}

/**
 * The paths a git tree holds, or `undefined` when it could not be listed for any
 * reason. Prefer {@link gitTreePathsResult} where the reason matters.
 */
export async function gitTreePaths(cwd: string, tree: string, options: GitRunOptions = {}): Promise<string[] | undefined> {
  const result = await gitTreePathsResult(cwd, tree, options)
  return result.ok ? result.paths : undefined
}

export type TreeEntriesResult =
  | {
    ok: true
    paths: string[]
    gitlinks: Set<string>
    /**
     * The git mode of each non-gitlink entry (`100644`, `100755`, `120000`), so a restore
     * knows the executable bit and the symlink kind of every path it writes.
     */
    modes: Map<string, string>
  }
  | { ok: false; error: string }

/**
 * What a git tree holds, keeping its submodule gitlinks apart from its files
 * (`git ls-tree -r -z --full-tree <tree>`).
 *
 * A submodule appears in a tree as mode `160000` / type `commit`. It is a directory in the
 * work tree, not a file: treating it as one would make a restore delete it (or try to write
 * a file where the submodule stands), so the listing reports those paths in `gitlinks` and
 * leaves them out of `paths` (audit B21). Same caps and overflow report as
 * {@link gitTreePathsResult}.
 */
export async function gitTreeEntriesResult(cwd: string, tree: string, options: GitRunOptions = {}): Promise<TreeEntriesResult> {
  if (typeof cwd !== 'string' || cwd.length === 0) return { ok: false, error: 'cwd must not be empty' }
  if (!isTreeId(tree)) return { ok: false, error: `not a git tree id: ${String(tree)}` }
  const root = (await gitRepoRoot(cwd)) ?? cwd
  const maxBytes = options.maxBuffer ?? GIT_LISTING_MAX_BYTES
  const overflow = (): TreeEntriesResult => ({
    ok: false,
    error: `listing the paths of tree ${tree} exceeded ${maxBytes} bytes — the repository is too large to list in one call`,
  })
  // Ask for the mode and the path only (`--format`, git 2.38+): the listing keeps the
  // size it had when it carried paths alone, so an existing cap means what it did.
  // An older git has no `--format`: fall back to the full `ls-tree` record.
  const formatted = await gitChecked(
    ['ls-tree', '-r', '-z', '--full-tree', '--format=%(objectmode)%x09%(path)', tree],
    root,
    cleanGitEnv(),
    { maxBuffer: maxBytes },
  )
  if (formatted.ok) {
    const paths: string[] = []
    const gitlinks = new Set<string>()
    const modes = new Map<string, string>()
    for (const entry of formatted.stdout.split('\0')) {
      if (entry.length === 0) continue
      const tab = entry.indexOf('\t')
      if (tab < 0) continue
      const mode = entry.slice(0, tab)
      const rel = entry.slice(tab + 1)
      if (rel.length === 0) continue
      if (mode === '160000') gitlinks.add(rel)
      else {
        paths.push(rel)
        modes.set(rel, mode)
      }
    }
    return { ok: true, paths, gitlinks, modes }
  }
  if (formatted.overflow === true) return overflow()
  const plain = await gitChecked(['ls-tree', '-r', '-z', '--full-tree', tree], root, cleanGitEnv(), { maxBuffer: maxBytes })
  if (!plain.ok) {
    if (plain.overflow === true) return overflow()
    return { ok: false, error: gitStepError(`git ls-tree could not list tree ${tree}`, plain) }
  }
  const paths: string[] = []
  const gitlinks = new Set<string>()
  const modes = new Map<string, string>()
  for (const entry of plain.stdout.split('\0')) {
    if (entry.length === 0) continue
    const tab = entry.indexOf('\t')
    if (tab < 0) continue
    const meta = entry.slice(0, tab).split(' ')
    const rel = entry.slice(tab + 1)
    if (rel.length === 0) continue
    if (meta[0] === '160000' || meta[1] === 'commit') gitlinks.add(rel)
    else {
      paths.push(rel)
      modes.set(rel, meta[0] ?? '')
    }
  }
  return { ok: true, paths, gitlinks, modes }
}

/**
 * The repository's sparse-checkout set: every path whose `git ls-files -v` status line
 * carries the skip-worktree bit (`S`, or `s` when assume-unchanged marks it lowercase),
 * read from the **real** index.
 *
 * Those paths are outside the cone: they are listed by git but deliberately absent from
 * disk. A temporary index that lost the bit would make `git add -A` record them as deleted
 * and a restore materialise them, so both the snapshot and the restore re-apply it
 * (audit B22). Returns `[]` when git cannot answer.
 */
async function gitSkipWorktreePaths(root: string, signal?: AbortSignal): Promise<string[]> {
  const result = await gitChecked(['ls-files', '-v', '-z'], root, cleanGitEnv(), signal === undefined ? {} : { signal })
  if (!result.ok) return []
  const out: string[] = []
  for (const entry of result.stdout.split('\0')) {
    if (entry.length < 2) continue
    const tag = entry[0]
    if (tag !== 'S' && tag !== 's') continue
    const rel = entry[1] === ' ' ? entry.slice(2) : entry.slice(1)
    if (rel.length > 0) out.push(rel)
  }
  return out
}

/**
 * Set the skip-worktree bit on `relPaths` in the index `env` points at (the temporary
 * capture/restore index), keeping only paths the index actually holds — `update-index
 * --skip-worktree` refuses a path it does not know.
 */
async function markSkipWorktree(root: string, env: NodeJS.ProcessEnv, relPaths: readonly string[], signal?: AbortSignal): Promise<void> {
  if (relPaths.length === 0) return
  const listed = await gitChecked(['ls-files', '-z'], root, env, signal === undefined ? {} : { signal })
  if (!listed.ok) return
  const present = new Set(listed.stdout.split('\0').filter(entry => entry.length > 0))
  const wanted = relPaths.filter(rel => present.has(rel))
  if (wanted.length === 0) return
  await gitWithInput(['update-index', '--skip-worktree', '-z', '--stdin'], root, env, `${wanted.join('\0')}\0`, signal)
}

interface GitRunCode extends GitRun {
  code: number | null
  /** stdout outgrew the call's cap: the command did not fail, its output did not fit. */
  overflow?: boolean
  /** The caller's signal killed the child: not a git failure, a cancellation. */
  aborted?: boolean
  /** No `git` binary on PATH (`ENOENT`): a host without git, not a git failure. */
  enoent?: boolean
  /**
   * The step never started: the repository configuration could not be neutralised, so
   * `stderr` holds the neutraliser's own message rather than anything git said.
   */
  neutraliseError?: boolean
}

/**
 * Run `git` with `input` on stdin (for `check-ignore --stdin` / `update-index`),
 * keeping the exit code. A `signal` kills the child, and the result is `aborted`.
 */
function runGitWithInput(args: string[], cwd: string, env: NodeJS.ProcessEnv, input: string, signal?: AbortSignal): Promise<GitRunCode> {
  if (signal?.aborted === true) {
    return Promise.resolve({ ok: false, code: null, stdout: '', stderr: ABORTED_CAPTURE, aborted: true })
  }
  return new Promise((resolve) => {
    let child: ReturnType<typeof spawn>
    try {
      child = spawn('git', ['-C', cwd, ...args], {
        cwd,
        env,
        timeout: GIT_TIMEOUT_MS,
        stdio: ['pipe', 'pipe', 'pipe'],
        ...(signal === undefined ? {} : { signal }),
      })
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
    child.on('error', (error: Error) => settle({
      ok: false, code: null, stdout: '', stderr: isAbortError(error) ? ABORTED_CAPTURE : error.message,
      ...(isAbortError(error) ? { aborted: true } : {}),
      ...((error as { code?: unknown }).code === 'ENOENT' ? { enoent: true } : {}),
    }))
    child.on('close', (code: number | null) => {
      if (signal?.aborted === true) {
        settle({ ok: false, code: null, stdout: '', stderr: ABORTED_CAPTURE, aborted: true })
        return
      }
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

/** The answer of {@link gitCheckIgnored}: the ignored subset, or why git could not say. */
interface CheckIgnoredResult {
  ok: boolean
  ignored: Set<string>
  /** Why git could not answer; only present when `ok` is false. */
  error?: string
}

/**
 * Which of `relPaths` the target tree's ignore rules ignore, asked of git at the
 * repository root (`git check-ignore --no-index -z --stdin`).
 *
 * `--no-index` makes the *ignore rules* (the `.gitignore` files just checked out)
 * the only thing that decides: the live index is not consulted, so a path the
 * target tree ignored is still reported as ignored when it was force-added to the
 * index afterwards (`build.log` as ignored build output, force-added in a later
 * turn). Index-aware mode answered "not ignored" for those, and the restore then
 * deleted them (audit B19).
 *
 * A git that cannot answer (no repository, git missing, timed out, a fatal error)
 * comes back as `ok: false` with the reason: the caller then deletes nothing rather
 * than guess — a wrong guess removes a file the user still needs — and it reports
 * that instead of a clean restore (audit S17).
 */
async function checkIgnoredRun(root: string, relPaths: readonly string[], excludesFile?: string): Promise<CheckIgnoredResult> {
  if (relPaths.length === 0) return { ok: true, ignored: new Set<string>() }
  const env = cleanGitEnv()
  const args = excludesFile === undefined
    ? ['check-ignore', '--no-index', '-z', '--stdin']
    : ['-c', `core.excludesFile=${excludesFile}`, 'check-ignore', '--no-index', '-z', '--stdin']
  // A path git is handed as a pathspec that STARTS with `:` is pathspec magic, not a
  // filename: `:!x/AGENTS.md` reads as an exclude pathspec (fatal here — `check-ignore`
  // does not support that magic) and `:/y` as "y from the repository root", so the answer
  // would be an error or a wrong ignore verdict for a real file of that name. Prefixing
  // every path with `./` makes it a plain pathspec again; git echoes the paths back
  // verbatim, so each one maps back to the repository-relative path it came from.
  const requested: Array<{ sent: string; rel: string }> = relPaths.map(rel => ({ sent: `./${rel}`, rel }))
  const bySpec = new Map(requested.map(entry => [entry.sent, entry.rel]))
  const run = await gitWithInput(args, root, env, `${requested.map(entry => entry.sent).join('\0')}\0`)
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
    // The verbatim echo maps back to the path that went in; a normalising git (or an entry
    // echoed without the `./`) still resolves by stripping the prefix it did add.
    ignored.add(bySpec.get(entry) ?? (entry.startsWith('./') ? entry.slice('./'.length) : entry))
  }
  return { ok: true, ignored }
}

/**
 * Which of `relPaths` the ignore rules ignore: the repository's `.gitignore` files and
 * `.git/info/exclude` on disk, plus — when `targetInfoExclude` is given — the patterns a
 * checkpoint recorded at its own turn (audit S10).
 *
 * `.git/info/exclude` lives in no tree, so a restore cannot recover the target turn's
 * version of it: a file it ignored then, un-ignored by a later turn and so present in the
 * pre-restore snapshot, would look un-ignored to the on-disk rules and be deleted. The
 * recorded patterns are asked of git through a temporary `core.excludesFile` and unioned
 * with the on-disk answer, so what the target turn ignored is ignored for the restore too.
 */
async function gitCheckIgnored(
  root: string,
  relPaths: readonly string[],
  targetInfoExclude?: string,
): Promise<CheckIgnoredResult> {
  const base = await checkIgnoredRun(root, relPaths)
  if (!base.ok) return base
  if (typeof targetInfoExclude !== 'string' || targetInfoExclude.trim().length === 0) return base
  let dir: string
  try {
    dir = mkdtempSync(join(tmpdir(), 'dsh-tui-exclude-'))
  } catch (error) {
    return {
      ok: false,
      ignored: new Set<string>(),
      error: `could not apply the checkpoint's own exclude rules: ${gitDetail(error instanceof Error ? error.message : String(error), 'no temporary directory')}`,
    }
  }
  try {
    const excludesFile = join(dir, 'exclude')
    writeFileSync(excludesFile, `${targetInfoExclude}\n`, { encoding: 'utf8', mode: FILE_MODE })
    const recorded = await checkIgnoredRun(root, relPaths, excludesFile)
    if (!recorded.ok) {
      return {
        ok: false,
        ignored: new Set<string>(),
        error: `could not apply the checkpoint's own exclude rules: ${recorded.error ?? 'git check-ignore failed'}`,
      }
    }
    const ignored = new Set(base.ignored)
    for (const rel of recorded.ignored) ignored.add(rel)
    return { ok: true, ignored }
  } finally {
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch { /* best effort */ }
  }
}

export interface RestoreOptions {
  /**
   * The tree the working tree had before the restore (the pre-rewind snapshot).
   * Files it held that the target tree lacks are removed — the files a later turn
   * created — unless the target's own `.gitignore` ignores them (asked of
   * `git check-ignore --no-index` once the target's ignore files are checked out, so
   * the ignore rules decide and a force-added path is still recognised as ignored).
   * Everything neither snapshot holds (build output such as `node_modules`) is left
   * alone.
   *
   * It is also the recovery point: a path it lists is one a checkpoint can bring
   * back, so an ignored file the checkout would overwrite is only a hazard when this
   * listing does *not* hold it (audit S18).
   */
  currentTree?: string
  /**
   * Cap on a tree's path listing, in bytes. Defaults to {@link GIT_LISTING_MAX_BYTES};
   * a test (or a very large repository) can lower or raise it.
   */
  listingMaxBytes?: number
  /**
   * The work tree the checkpoint was captured in (`TurnCheckpoint.repoRoot`).
   *
   * Worktrees of one repository share the object store, so a tree id captured in worktree
   * A resolves in worktree B too — restoring it there would silently overwrite B's files
   * with A's old state. When this is given and does not name the work tree `cwd` is in,
   * the restore refuses before touching anything.
   */
  expectedRepoRoot?: string
  /**
   * The repository's own exclude patterns (`<git-dir>/info/exclude`) as the checkpoint
   * recorded them (`TurnCheckpoint.infoExclude`, or a rewind state's) — audit S10.
   *
   * `.git/info/exclude` is in no tree, so the restore sees the *current* file, not the one
   * the target turn ran with. A file ignored through it at the target turn and un-ignored
   * later would otherwise be treated as not ignored and deleted from the working tree.
   * When given, these patterns are consulted beside the on-disk rules: anything they
   * ignore survives the restore just as something the target's `.gitignore` ignores does.
   */
  targetInfoExclude?: string
}

export interface RestoreResult {
  ok: boolean
  /** Files written from the target tree. */
  restored: number
  /** Files removed because the pre-restore snapshot had them and the target does not. */
  removed: number
  error?: string
  /**
   * Whether the restore had already written or removed at least one path before it
   * reported a failure. Absent (or false) means the restore refused *before* touching the
   * working tree, so a caller can tell a pre-write refusal — which changed nothing and may
   * be rolled back wholesale — from a partial restore whose displaced state must stay
   * reachable (re-audit H01).
   */
  wroteFiles?: boolean
}

/**
 * Whether some strict ancestor of `rel` is a leaf of the target tree (re-audit H01).
 *
 * A git tree cannot hold both `f` and `f/item`: when the target has a leaf at `f`, a path
 * `f/item` the pre-restore snapshot still names belongs to the directory the checkout just
 * replaced with that leaf (a symlink `f -> a` in the reported case). After the checkout such
 * a path runs *through* the leaf, so `git check-ignore` refuses it ("… is beyond a symbolic
 * link") and a removal pass driven by the snapshot would traverse it.
 */
function hasTargetLeafAncestor(rel: string, leaves: ReadonlySet<string>): boolean {
  let index = rel.indexOf('/')
  while (index !== -1) {
    if (leaves.has(rel.slice(0, index))) return true
    index = rel.indexOf('/', index + 1)
  }
  return false
}

/**
 * Whether `rel` still names a plain path in the work tree: every ancestor component is a
 * real directory (re-audit H01).
 *
 * A path beyond a symlink — the leaf the checkout just installed, or a link the worktree
 * already had — is not a repository path git will accept from `check-ignore --stdin`, and
 * `rmSync` on it would delete through the link, outside the repository. A component that is
 * gone (already removed) or a plain file where a directory was needed is not removable
 * either. Only the last component may be anything at all, so a dangling symlink the later
 * turn created is still a candidate (v0.5.3 S04).
 */
function removalPathIsPlain(root: string, rel: string): boolean {
  const parts = rel.split('/')
  let prefix = root
  for (let index = 0; index < parts.length - 1; index += 1) {
    const part = parts[index]
    if (part === undefined || part.length === 0) return false
    prefix = join(prefix, part)
    let stat
    try {
      stat = lstatSync(prefix)
    } catch {
      return false
    }
    if (!stat.isDirectory()) return false
  }
  return true
}

/** Collect every file a directory holds, as paths relative to the repository root. */
function listFilesUnder(dir: string, relDir: string, out: string[]): void {
  let entries
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch {
    return
  }
  for (const entry of entries) {
    const rel = `${relDir}/${entry.name}`
    const absolute = join(dir, entry.name)
    if (entry.isDirectory()) {
      listFilesUnder(absolute, rel, out)
      continue
    }
    out.push(rel)
  }
}

/**
 * Which of `paths` hold different content on disk than `tree` records, compared
 * against the restore's own temporary index (`git diff <tree>` — tree against working
 * tree, with the index read from `tree` and its stat cache empty, so the comparison
 * is by content).
 */
async function differingFromTree(
  root: string,
  tree: string,
  paths: readonly string[],
  env: NodeJS.ProcessEnv,
): Promise<{ ok: true; paths: string[] } | { ok: false; error: string }> {
  const result = await gitChecked(['--literal-pathspecs', 'diff', '--name-only', '-z', tree, '--', ...paths], root, env)
  if (!result.ok) {
    return { ok: false, error: gitStepError(`could not compare the working tree with tree ${tree}`, result, 'git diff failed') }
  }
  return { ok: true, paths: result.stdout.split('\0').filter(entry => entry.length > 0) }
}

/**
 * Every path of `tree` whose working-tree entry differs from it — by content, type or
 * executable bit — read against the restore's temporary index (`git diff <tree>`, whose
 * stat cache starts empty, so the comparison is by content).
 *
 * A restore writes only these paths: `git checkout-index -a -f` rewrote every file of the
 * tree, replacing bytes that already matched (and, for a file git has to recreate, widening
 * a restrictive mode such as `0600` to what the umask allows — v0.5.3 S03). No pathspec is
 * passed, so a large tree cannot overflow the argv limit.
 */
async function changedFromTree(
  root: string,
  tree: string,
  env: NodeJS.ProcessEnv,
): Promise<{ ok: true; paths: Set<string> } | { ok: false; error: string }> {
  const result = await gitChecked(['--literal-pathspecs', 'diff', '--name-only', '-z', tree], root, env)
  if (!result.ok) {
    return { ok: false, error: gitStepError(`could not compare the working tree with tree ${tree}`, result, 'git diff failed') }
  }
  return { ok: true, paths: new Set(result.stdout.split('\0').filter(entry => entry.length > 0)) }
}

/**
 * The mode a restored file should end up with: the target tree's executable bit on the
 * permission bits the file had before the checkout, so a restrictive mode (`0600`) is not
 * widened to the umask default when git has to recreate the file (v0.5.3 S03).
 *
 * Git records one bit of permission — whether the owner may execute — and the group and
 * other execute bits belong to the worktree, not to the tree. So restoring an executable
 * changes the owner's execute bit alone and leaves the other classes exactly as they
 * were: `0750` stays `0750`, `0640` becomes `0740` and `0600` becomes `0700`. Copying the
 * owner's bit onto every class is what used to widen `0750` to `0751` and `0640` to
 * `0751`, granting execute to classes that had no access to the file at all (re-audit M01).
 */
function restoredFileMode(previousMode: number, treeMode: string | undefined): number {
  if (treeMode !== '100755') return previousMode & ~0o111
  return previousMode | 0o100
}

/**
 * Files the restore's checkout would overwrite or delete that no checkpoint holds
 * (audit S18).
 *
 * `checkout-index -f` writes every path of the target tree and removes whatever sits
 * where it wants a file, so two kinds of file are lost for good:
 *
 * - a target path that is ignored *today* (the ignore rules on disk, which is what
 *   the capture saw) and whose on-disk content differs from the tree — an ignored
 *   `.env` that was in the tree and was edited afterwards: the capture skipped it, so
 *   no checkpoint has that edit;
 * - an ignored file inside a directory that a target path replaces with a file (a
 *   `build/huge.o` under an ignored `build/` where the target tree had a plain
 *   `build` file).
 *
 * A path the recovery point (`options.currentTree`) already lists is *not* a hazard:
 * a tracked file that matches `.gitignore` reaches the snapshot (audit B14), so
 * overwriting it is reversible — which is what keeps `dist/bundle.js`-style rewinds
 * working. A file whose content already equals the tree loses nothing either, so the
 * candidates are compared by content before anything is refused.
 */
async function restoreHazards(
  root: string,
  tree: string,
  target: readonly string[],
  current: readonly string[] | undefined,
  env: NodeJS.ProcessEnv,
): Promise<{ ok: true } | { ok: false; error: string }> {
  const targetSet = new Set(target)
  const recovery = new Set(current ?? [])
  const candidates = new Set<string>()
  for (const rel of target) {
    let stat
    try {
      stat = lstatSync(resolve(root, rel))
    } catch {
      continue // nothing on disk to lose
    }
    if (!stat.isDirectory()) {
      candidates.add(rel)
      continue
    }
    // The checkout puts a file where a directory stands, taking its contents with it.
    const under: string[] = []
    listFilesUnder(resolve(root, rel), rel, under)
    for (const inner of under) candidates.add(inner)
  }
  if (candidates.size === 0) return { ok: true }
  const ignored = await gitCheckIgnored(root, [...candidates])
  if (!ignored.ok) {
    return { ok: false, error: `could not ask git which files the restore would overwrite: ${ignored.error ?? 'git check-ignore failed'}` }
  }
  const atRisk = [...ignored.ignored].filter(rel => !recovery.has(rel)).sort()
  if (atRisk.length === 0) return { ok: true }
  // Paths the target tree does not hold are deleted outright; the rest are only lost
  // when their content differs from what the tree records.
  const doomed = atRisk.filter(rel => !targetSet.has(rel))
  const overwritten = atRisk.filter(rel => targetSet.has(rel))
  let differing: string[] = []
  if (overwritten.length > 0) {
    const compared = await differingFromTree(root, tree, overwritten, env)
    if (!compared.ok) return { ok: false, error: compared.error }
    differing = compared.paths
  }
  const lost = [...doomed, ...differing].sort()
  if (lost.length === 0) return { ok: true }
  const count = lost.length
  return {
    ok: false,
    error: `refusing to restore: the target tree would overwrite or delete ${count} ignored file${count === 1 ? '' : 's'} whose current content is in no checkpoint (${lost.join(', ')}) — move them aside or stop ignoring them, then rewind again`,
  }
}

/**
 * Type conflicts a forced checkout would resolve destructively (v0.5.3 S01, S02).
 *
 * `checkout-index -a -f` writes files wherever the target tree says, removing whatever sits
 * in the way: a file where the target needs a directory, or a whole directory where the
 * target has a file. When what is removed is a plain file at a plain-file path, the
 * overwrite is the point of the restore; the cases below are the ones where the *shape*
 * of the path changes and the displaced content can be lost for good unless the recovery
 * point (`currentTree`) holds it:
 *
 * - **An obstructing ancestor (S01).** The target tree holds `obj/a`, and on disk `obj` is
 *   a regular file (an ignored build artifact standing where the old directory was): the
 *   leaf `obj/a` is absent (`ENOTDIR`), so a leaf-only look says there is nothing to lose
 *   and the forced checkout deletes `obj` to make the directory. Every ancestor component
 *   of every target path is inspected on disk (`lstat`), and a non-directory whose path the
 *   recovery point does not hold refuses the restore.
 * - **A directory where the target has a file (S01, S02).** Everything under it goes, so
 *   any file the recovery point does not hold refuses — and an embedded git repository
 *   (a `.git` inside it) refuses on its own: the recovery tree records at most a gitlink
 *   (`160000`), which is only a commit id and cannot recreate the nested object database.
 * - **An embedded git repository in the recovery listing (S02).** `git ls-tree` reports a
 *   nested repository as a gitlink and nothing under it, so the pre-rewind listing is
 *   asked too: a target path at, under, or above a recovery gitlink would replace that
 *   repository, and refuses before anything is written.
 */
function restoreObstructions(
  root: string,
  target: readonly string[],
  recovery: readonly string[] | undefined,
  currentGitlinks: ReadonlySet<string>,
): { ok: true } | { ok: false; error: string } {
  const recoverySet = new Set(recovery ?? [])
  // (S02) A gitlink in the pre-rewind tree is an embedded git repository: replacing it,
  // writing into it, or putting a file where its directory stands destroys commits no
  // checkpoint holds (the tree carries only the commit id).
  for (const link of [...currentGitlinks].sort()) {
    const clash = target.find(rel => rel === link || rel.startsWith(`${link}/`) || link.startsWith(`${rel}/`))
    if (clash === undefined) continue
    return {
      ok: false,
      error: `refusing to restore: ${link} is an embedded git repository in the pre-rewind tree (a gitlink cannot recreate its .git database) and the target tree's ${clash} would replace it — move it aside or commit its work, then rewind again`,
    }
  }
  // (S01) Every ancestor component of a target path, shortest first: a non-directory there
  // is deleted by `checkout-index` to make the directory the target path needs.
  const ancestors = new Set<string>()
  for (const rel of target) {
    const segments = rel.split('/')
    for (let index = 1; index < segments.length; index += 1) ancestors.add(segments.slice(0, index).join('/'))
  }
  for (const prefix of [...ancestors].sort()) {
    let stat
    try {
      stat = lstatSync(resolve(root, prefix))
    } catch {
      continue // absent, or below a non-directory ancestor already refused above
    }
    if (stat.isDirectory()) continue
    if (recoverySet.has(prefix)) continue // the recovery point can put it back
    const kind = stat.isSymbolicLink() ? 'symlink' : stat.isFile() ? 'file' : 'special file'
    return {
      ok: false,
      error: `refusing to restore: the target tree needs ${prefix} to be a directory, and the ${kind} on disk would be destroyed to make it (its current content is in no checkpoint) — move ${prefix} aside, then rewind again`,
    }
  }
  // (S01/S02) A target file where a directory stands on disk: the checkout removes the
  // directory with everything under it.
  for (const rel of target) {
    let stat
    try {
      stat = lstatSync(resolve(root, rel))
    } catch {
      continue
    }
    if (!stat.isDirectory()) continue
    const absolute = resolve(root, rel)
    let embedded = false
    try {
      lstatSync(join(absolute, '.git'))
      embedded = true
    } catch { /* an ordinary directory */ }
    if (embedded) {
      return {
        ok: false,
        error: `refusing to restore: ${rel} is an embedded git repository (its .git database is in no checkpoint) and the target tree replaces it with a file — move ${rel} aside or commit its work, then rewind again`,
      }
    }
    const under: string[] = []
    listFilesUnder(absolute, rel, under)
    const lost = under.filter(inner => !recoverySet.has(inner)).sort()
    if (lost.length === 0) continue
    const count = lost.length
    const shown = lost.length > 8 ? `${lost.slice(0, 8).join(', ')}, …` : lost.join(', ')
    return {
      ok: false,
      error: `refusing to restore: the target tree would replace ${rel} (a directory) with a file, destroying ${count} file${count === 1 ? '' : 's'} whose current content is in no checkpoint (${shown}) — move them aside, then rewind again`,
    }
  }
  return { ok: true }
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
 * ignores (asked of `git check-ignore --no-index` once the target's ignore files are
 * on disk, so the ignore rules decide rather than the live index: a path force-added
 * later is still recognised as ignored), and with `options.targetInfoExclude` the patterns
 * the checkpoint recorded from `.git/info/exclude` (that file is in no tree, so a later
 * turn's version of it is the only one a restore could read otherwise), and anything
 * neither tree knows about (build output, `node_modules`) is untouched. A pre-rewind tree whose own listing
 * cannot be read (an `ls-tree` that outgrew its cap, say) refuses the restore before
 * anything is written, rather than skipping the removals and calling the result a
 * success; and a `git check-ignore` that cannot answer deletes nothing *and* reports
 * `{ ok: false }` with the reason instead of a clean restore (audit S17).
 *
 * Nothing an ignore rule covers is destroyed silently either (audit S18): before the
 * checkout, a target path whose on-disk file differs from the tree, or an ignored file
 * inside a directory the tree replaces with a file, is a hazard when the recovery point
 * (`options.currentTree`) cannot bring it back — the restore then refuses with the
 * paths named, and nothing is written.
 *
 * The removal pass only considers snapshot paths that are still plain worktree paths
 * (re-audit H01): a path below a target leaf — `f/item` once the target's symlink `f -> a`
 * is back — or below any other symlinked ancestor runs through that link, which
 * `git check-ignore` rejects and `rm` would follow out of the repository, so it is left out
 * of the ignore query and out of the removals. A failure that therefore happens after files
 * were already written reports `wroteFiles`, so the caller knows the restore is partial.
 *
 * A forced checkout never resolves a type conflict destructively either (v0.5.3 S01, S02):
 * a file or symlink standing where a target path needs a directory, a directory (or an
 * embedded git repository) where a target path is a file, and any target path overlapping
 * a nested repository the recovery listing reports as a gitlink all refuse before
 * `checkout-index` runs unless the recovery point holds what would be replaced.
 *
 * Restored content carries the repository's own line endings, not the raw blob bytes
 * (v0.5.3 S03): the capture wrote its tree with `git add -A` + `git write-tree`, so blobs
 * hold the canonical (clean-converted) form, and `checkout-index` writes them back through
 * the same conversion `git checkout` applies — `core.autocrlf`, `core.eol`, and
 * `.gitattributes` `text`/`eol`. Line endings are deliberately preserved: only executable
 * drivers (`filter.*`, `diff.*`) are neutralised, because a worktree file in any other form
 * would no longer match what git considers the tree's content. The changed-path comparison
 * (`git diff <tree>`, run against the temporary index) applies that conversion too, so a
 * file already in the configured worktree form — a CRLF file matching an LF blob under
 * `core.autocrlf=true` — is neither reported changed nor rewritten.
 *
 * A checkpoint also belongs to one work tree: `options.expectedRepoRoot` names the
 * work tree it was captured in, and a restore that would run in a different worktree of
 * the same repository refuses before touching anything (worktrees share the object
 * store, so the tree id would resolve there perfectly well).
 *
 * Submodules and sparse checkouts are left alone (audit B21/B22): a gitlink (`160000`
 * `commit`) is a directory in the work tree, so it is taken out of the temporary index
 * before `checkout-index` and out of the paths the removals consider; a path carrying the
 * skip-worktree bit is absent from disk on purpose, so the restore neither materialises it
 * nor treats it as a file a later turn created.
 *
 * Best-effort like the capture: failures come back as `{ ok: false, error }`, never as
 * an exception.
 */
export async function restoreGitTree(cwd: string, tree: string, options: RestoreOptions = {}): Promise<RestoreResult> {
  const fail = (error: string): RestoreResult => ({ ok: false, restored: 0, removed: 0, error })
  if (typeof cwd !== 'string' || cwd.length === 0) return fail('cwd must not be empty')
  if (!isTreeId(tree)) return fail(`not a git tree id: ${String(tree)}`)
  // The probe's verdict is kept apart: only a directory that really has no work tree is
  // "not a git work tree"; a neutraliser failure or a broken `.git` is reported as itself.
  const inspected = await inspectGitRepoRoot(cwd)
  if (inspected.kind === 'not-repo') return fail(`${cwd} is not a git work tree`)
  if (inspected.kind !== 'repo') return fail(inspected.kind === 'error' ? inspected.error : 'the repository root probe was cancelled')
  const root = inspected.root
  // A checkpoint belongs to the work tree it was captured in: worktrees share the object
  // store, so restoring another worktree's tree here would write that tree's files over
  // this one's. Refuse before listing, checking out or deleting anything.
  if (typeof options.expectedRepoRoot === 'string' && options.expectedRepoRoot.length > 0) {
    const expected = canonicalRoot(options.expectedRepoRoot)
    const actual = canonicalRoot(root)
    if (expected !== actual) {
      return fail(`refusing to restore: checkpoint belongs to worktree ${expected}, not ${actual}`)
    }
  }
  const listing = options.listingMaxBytes === undefined ? {} : { maxBuffer: options.listingMaxBytes }
  const listed = await gitTreeEntriesResult(root, tree, listing)
  if (!listed.ok) {
    // Say which failure it was: a listing that outgrew its cap is not a missing
    // tree, and reporting it as one sends the user hunting for an object that is
    // right there. Only a `cat-file` miss justifies "not in this repository".
    const known = await gitChecked(['cat-file', '-t', tree], root, cleanGitEnv())
    if (!known.ok) return fail(`git tree ${tree} is not in this repository`)
    return fail(listed.error)
  }
  // Submodule gitlinks are directories in the work tree, never files this restore may
  // write or delete (audit B21): they stay out of `target`, and their paths are removed
  // from the temporary index below so `checkout-index` cannot clobber the submodule.
  const target = listed.paths
  const targetGitlinks = listed.gitlinks
  /** Git mode of each target file (`100644` / `100755` / `120000`), for the mode restore. */
  const targetModes = listed.modes
  /** Files actually written by the checkout (unchanged ones are left alone — S03). */
  let restoredCount = 0
  // The pre-rewind tree's listing decides which files a later turn created, so it has
  // to be readable before anything is written: an overflowing or unreadable listing
  // used to skip the removals and still report success, leaving those files behind
  // while the UI said the rewind worked (audit S17). Refuse the restore instead —
  // nothing is checked out and nothing is deleted.
  let current: string[] | undefined
  // The pre-rewind tree's gitlinks are kept, not dropped (v0.5.3 S02): a nested repository
  // in that tree is only a commit id in the listing, and the object database under its
  // `.git` is in no tree — a forced checkout over it would destroy commits no checkpoint
  // can bring back.
  const currentGitlinks = new Set<string>()
  if (options.currentTree !== undefined) {
    const currentListing = await gitTreeEntriesResult(root, options.currentTree, listing)
    if (!currentListing.ok) {
      return fail(`the pre-rewind tree could not be listed, so files a later turn created would be left behind: ${currentListing.error}`)
    }
    current = currentListing.paths
    for (const link of currentListing.gitlinks) currentGitlinks.add(link)
  }

  // Sparse-checkout paths (`skip-worktree`) are tracked but deliberately absent from disk:
  // the restore must leave them out of the hazards it considers, out of the files it
  // deletes, and out of what it checks out (audit B22).
  const skipped = new Set(await gitSkipWorktreePaths(root))
  const targetSet = new Set(target)
  const skippedInTarget = [...skipped].filter(rel => targetSet.has(rel))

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
    // The fresh index has no skip-worktree bits: put them back for the target's
    // out-of-cone paths so `checkout-index` does not materialise files the user chose to
    // leave out of their sparse checkout.
    await markSkipWorktree(root, env, skippedInTarget)
    // A submodule is a gitlink, not a file: remove its path from the temporary index so
    // `checkout-index` neither writes a file over the submodule nor empties its directory
    // (audit B21).
    if (targetGitlinks.size > 0) {
      const dropped = await gitWithInput(
        ['update-index', '--force-remove', '-z', '--stdin'],
        root,
        env,
        `${[...targetGitlinks].join('\0')}\0`,
      )
      if (!dropped.ok) return fail(gitStepError('git update-index', dropped))
    }
    // Before anything is written: an ignored file the checkout would overwrite or
    // delete is in no checkpoint (captures leave ignored output out), so losing it is
    // permanent. Refuse here, naming the files, instead of destroying them and calling
    // the restore a success (audit S18). Nothing is checked out when this refuses.
    // Skip-worktree paths are excluded: they are not on disk and not ours to touch.
    const hazard = await restoreHazards(
      root,
      tree,
      target.filter(rel => !skipped.has(rel)),
      current?.filter(rel => !skipped.has(rel)),
      env,
    )
    if (!hazard.ok) return fail(hazard.error)
    // Type conflicts come next (v0.5.3 S01, S02): a file standing where the target needs a
    // directory, a directory (or embedded repository) where the target has a file, or a
    // path overlapping a nested repository the recovery point lists hold content the
    // recovery tree cannot recreate, so the forced checkout must not run. Run after the
    // ignore-hazard check so the ignored-file refusal above keeps naming its files.
    const obstruction = restoreObstructions(
      root,
      target.filter(rel => !skipped.has(rel)),
      current?.filter(rel => !skipped.has(rel)),
      currentGitlinks,
    )
    if (!obstruction.ok) return fail(obstruction.error)
    // Only the files whose working-tree entry differs from the tree are written (v0.5.3
    // S03): `checkout-index -a -f` rewrote every path of the tree, replacing bytes that
    // already matched and letting git recreate — and so widen — a file with a restrictive
    // mode. The comparison runs against the temporary index, so it sees the content, not
    // the repository's own staged state.
    const changed = await changedFromTree(root, tree, env)
    if (!changed.ok) return fail(changed.error)
    const toCheckout = target.filter(rel => !skipped.has(rel) && changed.paths.has(rel))
    // The permission bits each file had before the checkout, so they survive it.
    const previousModes = new Map<string, number>()
    for (const rel of toCheckout) {
      try {
        const stat = lstatSync(resolve(root, rel))
        if (stat.isFile()) previousModes.set(rel, stat.mode & 0o7777)
      } catch { /* absent on disk: nothing to preserve */ }
    }
    if (toCheckout.length > 0) {
      // `--stdin -z` keeps a large change set off the argv limit.
      const checkout = await gitWithInput(
        ['checkout-index', '-f', '-z', '--stdin'],
        root,
        env,
        `${toCheckout.join('\0')}\0`,
      )
      // `checkout-index` writes path by path, so a failure can leave the work tree with
      // some of the target's files: the caller must not treat this as a pre-write refusal
      // (re-audit H01).
      if (!checkout.ok) {
        return { ok: false, restored: 0, removed: 0, error: gitStepError('git checkout-index', checkout), wroteFiles: true }
      }
      restoredCount = toCheckout.length
      for (const rel of toCheckout) {
        const previous = previousModes.get(rel)
        const treeMode = targetModes.get(rel)
        if (previous === undefined || treeMode === '120000') continue
        try {
          chmodSync(resolve(root, rel), restoredFileMode(previous, treeMode))
        } catch { /* a mode that cannot be set leaves the umask default */ }
      }
    }
  } finally {
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch { /* best effort */ }
  }

  let removed = 0
  if (current !== undefined) {
    // Never delete a submodule directory (a gitlink in either tree) or an out-of-cone
    // sparse-checkout path: neither is a file a later turn created in the work tree
    // (audit B21/B22).
    const keep = new Set([...target, ...targetGitlinks, ...currentGitlinks, ...skipped])
    // The checkout has just replaced whatever stood at a target leaf, so a snapshot path
    // *below* a target leaf is no longer a repository path: `f/item` where the target holds
    // a symlink `f -> a` runs through that link, and `git check-ignore` fails on it — which
    // used to turn a restore that had already written files into a report of a preflight
    // refusal, dropping the snapshot that held the displaced data (re-audit H01). A path
    // whose ancestor is now a symlink, a file, or gone is left out for the same reason, and
    // it is excluded from the removals below so `rmSync` cannot delete through a link.
    const candidates = current.filter(rel =>
      !keep.has(rel) && !hasTargetLeafAncestor(rel, targetSet) && removalPathIsPlain(root, rel))
    // The target's `.gitignore` files are on disk now (just checked out), so git can
    // say which of these paths the target itself would ignore: a file a later turn
    // stopped ignoring was never part of the target's change set and must survive.
    // The checkpoint's own exclude patterns count as ignored too (audit S10): a file the
    // target turn ignored through `.git/info/exclude` — which is in no tree — must
    // survive even after a later turn stopped ignoring it.
    const checked = await gitCheckIgnored(root, candidates, options.targetInfoExclude)
    if (!checked.ok) {
      // When git cannot answer, delete nothing rather than guess: leaving a file
      // behind is recoverable, removing one the user still needs may not be. Say so
      // rather than report a clean restore — the files are still on disk, so the UI
      // must not claim the rewind finished (audit S17).
      return {
        ok: false,
        restored: restoredCount,
        removed: 0,
        error: `could not ask git which paths the target tree ignores, so the files a later turn created were left in place: ${checked.error ?? 'git check-ignore failed'}`,
        // The checkout has already run: whatever it wrote stays written, so a caller has to
        // keep the pre-restore state reachable rather than roll the swap record back
        // (re-audit H01).
        ...(restoredCount > 0 ? { wroteFiles: true } : {}),
      }
    }
    const failedRemovals: string[] = []
    for (const rel of candidates) {
      if (checked.ignored.has(rel)) continue
      const absolute = resolve(root, rel)
      const within = relative(root, absolute)
      // A path that leaves the repository is never touched. The guard is on whole `..`
      // segments, not a `..` prefix: `..abc` is an ordinary file name a later turn created,
      // and the old prefix test skipped it (v0.5.3 S04).
      if (within.length === 0 || within === '..' || within.startsWith(`..${sep}`) || isAbsolute(within)) continue
      // `lstat`, not `existsSync`: a dangling symlink (`link -> missing`) is a file the
      // later turn created, and `existsSync` follows the link and reports it absent (S04).
      let stat
      try {
        stat = lstatSync(absolute)
      } catch {
        continue // already gone (or below something that is not a directory)
      }
      try {
        if (stat.isDirectory()) {
          // The checkout just replaced a file the recovery tree held with a directory the
          // target tree needs (`obj` → `obj/a`): that directory is the target's, not a
          // leftover. Any other directory at a blob's path holds content no snapshot
          // describes, so it is reported rather than deleted.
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
      // Prune the directories the removal emptied, stopping before the repository root.
      // `rmdir` removes an empty directory only, so a directory that still holds anything
      // stops the walk without a separate emptiness check.
      let parent = dirname(absolute)
      while (parent !== root && parent.startsWith(`${root}${sep}`)) {
        try {
          rmdirSync(parent)
        } catch {
          break // not empty, already gone, or not removable
        }
        parent = dirname(parent)
      }
    }
    if (failedRemovals.length > 0) {
      return {
        ok: false,
        restored: restoredCount,
        removed,
        error: `removed ${removed} file${removed === 1 ? '' : 's'} a later turn created, but could not remove ${failedRemovals.length}: ${failedRemovals.join(', ')} — the working tree is not fully restored`,
        ...(restoredCount > 0 || removed > 0 ? { wroteFiles: true } : {}),
      }
    }
  }
  return { ok: true, restored: restoredCount, removed }
}
