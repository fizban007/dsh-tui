import { execFileSync, spawnSync } from 'node:child_process'
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  captureBaselineCheckpoint,
  captureFailureFor,
  captureTurnCheckpoint,
  BASE_NEUTRAL_CONFIG,
  CHECKPOINT_PIN_REF_NAMESPACE,
  CHECKPOINT_STORE_VERSION,
  checkpointMetaPath,
  checkpointMissReason,
  checkpointPinRef,
  checkpointsDir,
  checkpointsPath,
  cleanGitEnv,
  clearRewindState,
  ensureCheckpointTreeAvailable,
  pinCheckpointTree,
  unpinCheckpointTree,
  unpinSessionCheckpointTrees,
  gitDetail,
  gitTreeEntriesResult,
  gitTreePaths,
  gitTreePathsResult,
  gitTreeSnapshot,
  inspectGitRepoRoot,
  isGitWorkTree,
  loadCheckpoints,
  MAX_CHECKPOINTS_PER_SESSION,
  pruneCheckpoints,
  recordCaptureFailure,
  resetCaptureFailures,
  restoreGitTree,
  saveCheckpoint,
  saveRewindState,
  snapshotWorkingTree,
} from '../src/state/checkpoints.js'

const previousUmask = process.umask(0o022)
const scratch: string[] = []

afterEach(() => {
  process.umask(previousUmask)
  while (scratch.length > 0) {
    const dir = scratch.pop()
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true })
  }
})

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  scratch.push(dir)
  return dir
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' }).trim()
}

/** A throwaway git repository with one committed file. */
function gitRepo(): string {
  const dir = tempDir('dsh-tui-checkpoint-repo-')
  git(dir, 'init', '-q')
  git(dir, 'config', 'user.email', 'test@example.invalid')
  git(dir, 'config', 'user.name', 'Test')
  writeFileSync(join(dir, 'a.txt'), 'one\n', 'utf8')
  git(dir, 'add', '-A')
  git(dir, 'commit', '-qm', 'init')
  return dir
}

/** The real git executable on PATH (before a test prepends a PATH shim). */
function findRealGit(): string {
  for (const dir of (process.env.PATH ?? '').split(delimiter)) {
    if (dir.length === 0) continue
    const candidate = join(dir, 'git')
    if (existsSync(candidate)) return candidate
  }
  throw new Error('git executable not found on PATH')
}

/** Create a nested git repository at `dir` with one commit; returns its HEAD SHA. */
function nestedGitRepo(dir: string): string {
  mkdirSync(dir, { recursive: true })
  git(dir, 'init', '-q')
  git(dir, 'config', 'user.email', 'test@example.invalid')
  git(dir, 'config', 'user.name', 'Test')
  writeFileSync(join(dir, 'nested.txt'), 'nested\n', 'utf8')
  git(dir, 'add', '-A')
  git(dir, 'commit', '-qm', 'nested commit')
  return git(dir, 'rev-parse', 'HEAD')
}

/** Record the checked-out nested repo at `rel` as a `160000` gitlink in `repo`. */
function commitGitlink(repo: string, rel: string): void {
  const sha = git(join(repo, rel), 'rev-parse', 'HEAD')
  git(repo, 'update-index', '--add', '--cacheinfo', `160000,${sha},${rel}`)
  git(repo, 'commit', '-qm', `add ${rel} gitlink`)
}

function stateEnv(): { env: NodeJS.ProcessEnv; home: string } {
  const home = tempDir('dsh-tui-checkpoint-state-')
  return { env: { HOME: home, XDG_STATE_HOME: join(home, 'state') } as NodeJS.ProcessEnv, home }
}

describe('git tree snapshots', () => {
  it('snapshots the working tree without touching the repository index', () => {
    const repo = gitRepo()
    // Stage one thing, then change the working tree further: the real index must
    // keep exactly what the user staged.
    writeFileSync(join(repo, 'staged.txt'), 'staged\n', 'utf8')
    git(repo, 'add', 'staged.txt')
    writeFileSync(join(repo, 'a.txt'), 'two\n', 'utf8')
    writeFileSync(join(repo, 'untracked.txt'), 'new\n', 'utf8')
    const indexBefore = readFileSync(join(repo, '.git', 'index'))

    return gitTreeSnapshot(repo).then((tree) => {
      expect(tree).toMatch(/^[0-9a-f]{40,64}$/)
      // A real tree object, in the repository's own object store.
      expect(git(repo, 'cat-file', '-t', tree as string)).toBe('tree')
      // The snapshot followed the working tree: the new content, not the staged one.
      expect(git(repo, 'show', `${tree}:a.txt`).trim()).toBe('two')
      expect(git(repo, 'show', `${tree}:untracked.txt`).trim()).toBe('new')
      // The user's index is byte-for-byte what it was.
      expect(readFileSync(join(repo, '.git', 'index')).equals(indexBefore)).toBe(true)
      expect(git(repo, 'diff', '--cached', '--name-only')).toBe('staged.txt')
    })
  })

  it('returns undefined outside a git work tree', async () => {
    const dir = tempDir('dsh-tui-checkpoint-nogit-')
    expect(await gitTreeSnapshot(dir)).toBeUndefined()
    expect(await gitTreeSnapshot('')).toBeUndefined()
  })

  it('checkpoints a tracked file that matches .gitignore, so a rewind reverts it (audit B14)', async () => {
    const repo = tempDir('dsh-tui-checkpoint-tracked-ignored-')
    git(repo, 'init', '-q')
    git(repo, 'config', 'user.email', 'test@example.invalid')
    git(repo, 'config', 'user.name', 'Test')
    writeFileSync(join(repo, '.gitignore'), 'dist/\n', 'utf8')
    mkdirSync(join(repo, 'dist'), { recursive: true })
    writeFileSync(join(repo, 'dist', 'bundle.js'), 'v1\n', 'utf8')
    writeFileSync(join(repo, 'a.txt'), 'one\n', 'utf8')
    // Force-added: tracked even though `dist/` is ignored.
    git(repo, 'add', '-f', '.gitignore', 'dist/bundle.js', 'a.txt')
    git(repo, 'commit', '-qm', 'init')

    const before = await snapshotWorkingTree(repo)
    expect(before.ok).toBe(true)
    expect(git(repo, 'show', `${before.tree}:dist/bundle.js`).trim()).toBe('v1')

    // A later turn edits the ignored-but-tracked file; an untracked, never-ignored
    // file is added as well.
    writeFileSync(join(repo, 'dist', 'bundle.js'), 'v2\n', 'utf8')
    writeFileSync(join(repo, 'a.txt'), 'two\n', 'utf8')
    writeFileSync(join(repo, 'later.txt'), 'made later\n', 'utf8')
    const after = await snapshotWorkingTree(repo)
    expect(after.ok).toBe(true)
    expect(git(repo, 'show', `${after.tree}:dist/bundle.js`).trim()).toBe('v2')

    // Rewinding to the first snapshot puts the tracked-but-ignored file back: before
    // the fix it was missing from every snapshot, so its edit survived the rewind.
    const restored = await restoreGitTree(repo, before.tree as string, { currentTree: after.tree })
    expect(restored.ok).toBe(true)
    expect(readFileSync(join(repo, 'dist', 'bundle.js'), 'utf8')).toBe('v1\n')
    expect(readFileSync(join(repo, 'a.txt'), 'utf8')).toBe('one\n')
    expect(existsSync(join(repo, 'later.txt'))).toBe(false)
    // An ignored path git never tracked is still left out of the snapshot.
    writeFileSync(join(repo, 'dist', 'cache.tmp'), 'cache\n', 'utf8')
    const fresh = await snapshotWorkingTree(repo)
    expect(git(repo, 'ls-tree', '-r', '--name-only', fresh.tree as string).split('\n')).not.toContain('dist/cache.tmp')
  })

  it('re-hashes a tracked file whose size and mtime still match the index (audit B14)', async () => {
    const repo = gitRepo()
    // Seeding the temporary index from the repository's index copies its stat cache
    // too, and `git add -A` trusts that cache: with the file size unchanged and the
    // recorded mtime still matching — ctime ignored — git takes the file as
    // unchanged and the snapshot keeps the old blob unless the seed clears the stat
    // data. The file is back-dated first so its index entry is never "racily clean"
    // (a fresh copy of the index is always newer), which makes the case deterministic
    // instead of depending on how fast the test runs.
    git(repo, 'config', 'core.trustctime', 'false')
    const past = new Date(Date.now() - 5000)
    utimesSync(join(repo, 'a.txt'), past, past)
    git(repo, 'add', '-A')
    const before = statSync(join(repo, 'a.txt'))
    writeFileSync(join(repo, 'a.txt'), 'two\n', 'utf8') // same 4 bytes as "one\n"
    utimesSync(join(repo, 'a.txt'), before.atime, before.mtime)

    const snap = await snapshotWorkingTree(repo)
    expect(snap.ok).toBe(true)
    expect(git(repo, 'show', `${snap.tree}:a.txt`).trim()).toBe('two')
  })
})

describe('rewind checkpoints', () => {
  it('records a completed turn and round-trips it through the store', async () => {
    const repo = gitRepo()
    const { env } = stateEnv()
    const result = await captureTurnCheckpoint({ sessionId: 'session-1', turn: 1, seq: 7, cwd: repo, env, now: () => 1234 })
    expect(result.ok).toBe(true)
    expect(result.checkpoint).toMatchObject({ sessionId: 'session-1', turn: 1, seq: 7, createdAt: 1234 })
    expect(result.checkpoint?.tree).toMatch(/^[0-9a-f]{40,64}$/)

    const stored = loadCheckpoints('session-1', env)
    expect(stored).toEqual([result.checkpoint])
    expect(checkpointsPath('session-1', env)).toContain(join('dsh-tui', 'checkpoints', 'session-1.json'))
  })

  it('creates a private directory and file under umask 022', async () => {
    process.umask(0o022)
    const repo = gitRepo()
    const { env, home } = stateEnv()
    expect((await captureTurnCheckpoint({ sessionId: 'session-private', turn: 1, cwd: repo, env })).ok).toBe(true)
    expect(statSync(join(home, 'state', 'dsh-tui', 'checkpoints')).mode & 0o777).toBe(0o700)
    expect(statSync(checkpointsPath('session-private', env)).mode & 0o777).toBe(0o600)
  })
  it('replaces a repeated turn and keeps turns in order', async () => {
    const repo = gitRepo()
    const { env } = stateEnv()
    await captureTurnCheckpoint({ sessionId: 's', turn: 2, cwd: repo, env, now: () => 2 })
    await captureTurnCheckpoint({ sessionId: 's', turn: 1, cwd: repo, env, now: () => 1 })
    expect(loadCheckpoints('s', env).map(entry => entry.turn)).toEqual([1, 2])
    await captureTurnCheckpoint({ sessionId: 's', turn: 1, cwd: repo, env, now: () => 99 })
    const replaced = loadCheckpoints('s', env)
    expect(replaced.map(entry => entry.turn)).toEqual([1, 2])
    expect(replaced[0]?.createdAt).toBe(99)
  })

  it('prunes to the newest checkpoints per session', async () => {
    const { env } = stateEnv()
    for (let turn = 1; turn <= MAX_CHECKPOINTS_PER_SESSION + 7; turn += 1) {
      expect(saveCheckpoint({ sessionId: 's-prune', turn, tree: 'a'.repeat(40), createdAt: turn }, env).ok).toBe(true)
    }
    const stored = loadCheckpoints('s-prune', env)
    expect(stored).toHaveLength(MAX_CHECKPOINTS_PER_SESSION)
    expect(stored[0]?.turn).toBe(8)
    expect(stored[stored.length - 1]?.turn).toBe(MAX_CHECKPOINTS_PER_SESSION + 7)
  })

  it('skips cleanly outside a git work tree and records no failure either', async () => {
    const dir = tempDir('dsh-tui-checkpoint-plain-')
    const { env } = stateEnv()
    const result = await captureTurnCheckpoint({ sessionId: 'session-plain', turn: 1, cwd: dir, env })
    expect(result.ok).toBe(false)
    expect(result.skipped).toBe(true)
    expect(result.checkpoint).toBeUndefined()
    expect(result.error).toContain('not a git work tree')
    expect(existsSync(checkpointsPath('session-plain', env))).toBe(false)
    // Not a failure: nothing is recorded in the sidecar or in memory, so `/rewind` reads
    // the ordinary "not recorded" case instead of blaming a capture error.
    expect(existsSync(checkpointMetaPath('session-plain', env))).toBe(false)
    expect(captureFailureFor('session-plain', 1, env)).toBeUndefined()
    expect(checkpointMissReason('session-plain', 1, env)).toEqual({ reason: 'not-recorded' })
  })
  it('omits seq when the event carried none and rejects bad input', async () => {
    const repo = gitRepo()
    const { env } = stateEnv()
    const listed = await captureTurnCheckpoint({ sessionId: 's-noseq', turn: 1, cwd: repo, env })
    expect(listed.ok).toBe(true)
    expect(listed.checkpoint?.seq).toBeUndefined()
    expect('seq' in (listed.checkpoint ?? {})).toBe(false)
    expect((await captureTurnCheckpoint({ sessionId: '', turn: 1, cwd: repo, env })).ok).toBe(false)
    expect((await captureTurnCheckpoint({ sessionId: 's', turn: 0, cwd: repo, env })).ok).toBe(false)
  })
})

describe('checkpoint store atomicity (audit S12)', () => {
  it('moves an unparseable store aside to .bak instead of overwriting it', async () => {
    const repo = gitRepo()
    const { env } = stateEnv()
    const file = checkpointsPath('s-bak', env)
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, '{ this is not a checkpoint list', 'utf8')

    expect(loadCheckpoints('s-bak', env)).toEqual([])
    expect((await captureTurnCheckpoint({ sessionId: 's-bak', turn: 1, cwd: repo, env })).ok).toBe(true)

    const backup = `${file}.bak`
    expect(readFileSync(backup, 'utf8')).toBe('{ this is not a checkpoint list')
    expect(loadCheckpoints('s-bak', env)).toHaveLength(1)

    // A second unreadable store takes the next free name, so the first backup survives.
    writeFileSync(file, 'still broken', 'utf8')
    expect(saveCheckpoint({ sessionId: 's-bak', turn: 2, tree: 'b'.repeat(40), createdAt: 2 }, env).ok).toBe(true)
    expect(readFileSync(backup, 'utf8')).toBe('{ this is not a checkpoint list')
    expect(readFileSync(`${file}.bak.1`, 'utf8')).toBe('still broken')
    expect(loadCheckpoints('s-bak', env).map(entry => entry.turn)).toEqual([2])
  })

  it('leaves no temporary file or lock behind after a save', async () => {
    const repo = gitRepo()
    const { env } = stateEnv()
    expect((await captureTurnCheckpoint({ sessionId: 's-tmp', turn: 1, cwd: repo, env })).ok).toBe(true)
    expect(saveRewindState('s-tmp', 1, 'c'.repeat(40), env).ok).toBe(true)
    const file = checkpointsPath('s-tmp', env)
    expect(readdirSync(dirname(file))).toEqual(['s-tmp.json'])
  })
  it('records the tree as it stands now for a session opened after its turns', async () => {
    const repo = gitRepo()
    const { env } = stateEnv()
    // The resumed session has 44 turns behind it and no checkpoints for them.
    writeFileSync(join(repo, 'a.txt'), 'as resumed\n', 'utf8')
    const baseline = await captureBaselineCheckpoint({ sessionId: 's-resumed', turn: 44, cwd: repo, env, now: () => 77 })
    expect(baseline.ok).toBe(true)
    expect(baseline.checkpoint).toMatchObject({ sessionId: 's-resumed', turn: 44, createdAt: 77 })
    // No `turn/end` was seen for that turn, so there is no seq to record.
    expect(baseline.checkpoint?.seq).toBeUndefined()
    // The snapshot really is the working tree at the moment the session was opened.
    expect(git(repo, 'show', `${baseline.checkpoint?.tree ?? ''}:a.txt`).trim()).toBe('as resumed')
    expect(loadCheckpoints('s-resumed', env).map(entry => entry.turn)).toEqual([44])
  })

  it('never replaces a checkpoint that is already recorded for that turn', async () => {
    const repo = gitRepo()
    const { env } = stateEnv()
    const captured = await captureTurnCheckpoint({ sessionId: 's-seq', turn: 3, seq: 12, cwd: repo, env, now: () => 1 })
    // Re-opening the session must leave the turn's own snapshot exactly as it was: the
    // working tree may be a rewound or hand-edited one, and overwriting the tree would
    // lose what that turn produced (and, with it, the fork point).
    writeFileSync(join(repo, 'a.txt'), 'changed by hand\n', 'utf8')
    const baseline = await captureBaselineCheckpoint({ sessionId: 's-seq', turn: 3, cwd: repo, env, now: () => 2 })
    expect(baseline.ok).toBe(true)
    expect(baseline.checkpoint?.seq).toBe(12)
    expect(baseline.checkpoint?.tree).toBe(captured.checkpoint?.tree)
    const stored = loadCheckpoints('s-seq', env)
    expect(stored).toHaveLength(1)
    expect(stored[0]).toMatchObject({ turn: 3, seq: 12, tree: captured.checkpoint?.tree })
    // The tree is still the one the turn ended with, not what is on disk now.
    expect(git(repo, 'show', `${stored[0]?.tree ?? ''}:a.txt`).trim()).toBe('one')
  })
  it('records a pre-rewind state beside the turn checkpoint without replacing it', async () => {
    const repo = gitRepo()
    const { env } = stateEnv()
    const captured = await captureTurnCheckpoint({ sessionId: 's-rw', turn: 2, seq: 9, cwd: repo, env, now: () => 1 })
    writeFileSync(join(repo, 'a.txt'), 'later\n', 'utf8')
    const later = await gitTreeSnapshot(repo)
    expect(later).toMatch(/^[0-9a-f]{40,64}$/)
    expect(saveRewindState('s-rw', 2, later ?? '', env, () => 5).ok).toBe(true)
    const stored = loadCheckpoints('s-rw', env)
    expect(stored).toHaveLength(1)
    // The turn keeps its own tree and its fork point; the pre-rewind tree lives beside them.
    expect(stored[0]).toMatchObject({ turn: 2, seq: 9, tree: captured.checkpoint?.tree })
    expect(stored[0]?.rewind).toEqual({ tree: later, createdAt: 5 })
    // A re-capture of the same turn without a seq keeps seq and the rewind state.
    writeFileSync(join(repo, 'a.txt'), 'again\n', 'utf8')
    await captureTurnCheckpoint({ sessionId: 's-rw', turn: 2, cwd: repo, env, now: () => 6 })
    const recaptured = loadCheckpoints('s-rw', env)
    expect(recaptured[0]).toMatchObject({ turn: 2, seq: 9 })
    expect(recaptured[0]?.rewind).toEqual({ tree: later, createdAt: 5 })
    // Neither does a baseline on resume replace it.
    const baseline = await captureBaselineCheckpoint({ sessionId: 's-rw', turn: 2, cwd: repo, env, now: () => 7 })
    expect(baseline.checkpoint?.rewind).toEqual({ tree: later, createdAt: 5 })
    // For a turn with no checkpoint yet, the pre-rewind snapshot becomes its checkpoint.
    expect(saveRewindState('s-rw-only', 4, later ?? '', env, () => 8).ok).toBe(true)
    const only = loadCheckpoints('s-rw-only', env)
    expect(only).toHaveLength(1)
    expect(only[0]).toMatchObject({ turn: 4, tree: later })
    expect(only[0]?.rewind).toEqual({ tree: later, createdAt: 8 })
    // Bad input is reported, not thrown.
    expect(saveRewindState('s-rw-only', 4, 'not-a-tree', env).ok).toBe(false)
    expect(saveRewindState('s-rw-only', 0, later ?? '', env).ok).toBe(false)
  })

  it('prunes checkpoints beyond the turn a rewind cut back to', () => {
    const { env } = stateEnv()
    for (const turn of [1, 2, 3]) {
      saveCheckpoint({ sessionId: 's-cut', turn, tree: 'a'.repeat(40), createdAt: turn }, env)
    }
    expect(pruneCheckpoints('s-cut', 1, env).ok).toBe(true)
    expect(loadCheckpoints('s-cut', env).map(entry => entry.turn)).toEqual([1])
    // Pruning everything left removes the store file rather than leaving it empty.
    expect(pruneCheckpoints('s-cut', 0, env).ok).toBe(true)
    expect(existsSync(checkpointsPath('s-cut', env))).toBe(false)
    expect(loadCheckpoints('s-cut', env)).toEqual([])
  })
})

describe('why a turn has no checkpoint (audit B15)', () => {
  afterEach(() => { resetCaptureFailures() })

  it('names the 50-turn cap for a turn it dropped', () => {
    const { env } = stateEnv()
    for (let turn = 1; turn <= MAX_CHECKPOINTS_PER_SESSION + 7; turn += 1) {
      expect(saveCheckpoint({ sessionId: 's-cap', turn, tree: 'a'.repeat(40), createdAt: turn }, env).ok).toBe(true)
    }
    // Turns 1–7 were dropped by the cap; the kept ones are 8..57.
    expect(checkpointMissReason('s-cap', 3, env)).toEqual({ reason: 'dropped-by-cap', kept: MAX_CHECKPOINTS_PER_SESSION })
    expect(checkpointMissReason('s-cap', 7, env)).toEqual({ reason: 'dropped-by-cap', kept: MAX_CHECKPOINTS_PER_SESSION })
    expect(checkpointMissReason('s-cap', 8, env)).toEqual({ reason: 'not-recorded' })
    expect(checkpointMissReason('s-cap', 99, env)).toEqual({ reason: 'not-recorded' })
    // The cap is remembered in the sidecar beside the store, not inside the store.
    expect(JSON.parse(readFileSync(checkpointMetaPath('s-cap', env), 'utf8'))).toMatchObject({ droppedThrough: 7 })
    expect(loadCheckpoints('s-cap', env)).toHaveLength(MAX_CHECKPOINTS_PER_SESSION)
  })
  it('records a failed capture inside a git work tree and names its error', async () => {
    // A real failure — the repository's index is corrupt, so the snapshot's fail-closed
    // `git ls-files` pre-check fails — as opposed to a plain directory, which is skipped silently.
    const repo = gitRepo()
    writeFileSync(join(repo, '.git', 'index'), 'not a git index', 'utf8')
    const { env } = stateEnv()
    const failed = await captureTurnCheckpoint({ sessionId: 's-fail', turn: 2, cwd: repo, env })
    expect(failed.ok).toBe(false)
    expect(failed.skipped).toBeUndefined()
    expect(failed.error).toMatch(/could not inspect nested gitlink filters: /)
    expect(failed.error).toMatch(/index/i)
    expect(checkpointMissReason('s-fail', 2, env)).toEqual({ reason: 'capture-failed', error: failed.error })
    expect(captureFailureFor('s-fail', 2, env)).toMatchObject({ turn: 2 })
    // Turn 1 was never attempted: that is the ordinary "not recorded" case.
    expect(checkpointMissReason('s-fail', 1, env)).toEqual({ reason: 'not-recorded' })
  })
})

describe('restoring a checkpoint tree', () => {
  it('puts the working tree back and drops the files a later turn created', async () => {
    const repo = gitRepo()
    git(repo, 'config', 'user.email', 'test@example.invalid')
    // The user stages something of their own: the restore must leave the index alone
    // and the staged file itself in place (it is part of both snapshots).
    writeFileSync(join(repo, 'staged.txt'), 'staged by the user\n', 'utf8')
    git(repo, 'add', 'staged.txt')
    // Turn 1: a.txt changed, b.txt created.
    writeFileSync(join(repo, 'a.txt'), 'after turn 1\n', 'utf8')
    writeFileSync(join(repo, 'b.txt'), 'created in turn 1\n', 'utf8')
    const turn1 = await gitTreeSnapshot(repo)
    expect(turn1).toBeDefined()
    const indexBefore = readFileSync(join(repo, '.git', 'index'))
    // Turn 2: a.txt changed again, b.txt deleted, c.txt created in a subdirectory.
    writeFileSync(join(repo, 'a.txt'), 'after turn 2\n', 'utf8')
    rmSync(join(repo, 'b.txt'))
    mkdirSync(join(repo, 'nested'), { recursive: true })
    writeFileSync(join(repo, 'nested', 'c.txt'), 'created in turn 2\n', 'utf8')
    const turn2 = await gitTreeSnapshot(repo)
    expect(turn2).toBeDefined()

    const restored = await restoreGitTree(repo, turn1 as string, { currentTree: turn2 as string })
    // Two files are written (a.txt changed, b.txt was deleted); staged.txt already matches
    // the target tree, so it is not checked out at all (v0.5.3 S03).
    expect(restored).toEqual({ ok: true, restored: 2, removed: 1 })
    // a.txt is back to its turn-1 content, b.txt is back, c.txt is gone.
    expect(readFileSync(join(repo, 'a.txt'), 'utf8')).toBe('after turn 1\n')
    expect(readFileSync(join(repo, 'b.txt'), 'utf8')).toBe('created in turn 1\n')
    expect(existsSync(join(repo, 'nested', 'c.txt'))).toBe(false)
    // The user's index is byte-for-byte unchanged, and what they staged is still staged.
    expect(readFileSync(join(repo, '.git', 'index')).equals(indexBefore)).toBe(true)
    expect(git(repo, 'diff', '--cached', '--name-only')).toBe('staged.txt')
    expect(readFileSync(join(repo, 'staged.txt'), 'utf8')).toBe('staged by the user\n')
    // The restored tree is really the checkpoint's: its paths match turn 1's.
    expect((await gitTreePaths(repo, turn1 as string))?.sort()).toEqual(['a.txt', 'b.txt', 'staged.txt'])
  })

  it('leaves files no snapshot holds alone (gitignored output is not deleted)', async () => {
    const repo = gitRepo()
    writeFileSync(join(repo, '.gitignore'), 'ignored/\n', 'utf8')
    writeFileSync(join(repo, 'a.txt'), 'after turn 1\n', 'utf8')
    const turn1 = await gitTreeSnapshot(repo)
    // Ignored build output plus a user file that was never snapshotted.
    mkdirSync(join(repo, 'ignored'), { recursive: true })
    writeFileSync(join(repo, 'ignored', 'out.bin'), 'cache\n', 'utf8')
    const turn2 = await gitTreeSnapshot(repo)
    expect(await gitTreePaths(repo, turn1 as string)).not.toContain('ignored/out.bin')

    const restored = await restoreGitTree(repo, turn1 as string, { currentTree: turn2 as string })
    expect(restored.ok).toBe(true)
    expect(readFileSync(join(repo, 'ignored', 'out.bin'), 'utf8')).toBe('cache\n')
    expect(readFileSync(join(repo, 'a.txt'), 'utf8')).toBe('after turn 1\n')
  })

  it('restores the whole repository when the session sits in a subdirectory', async () => {
    const repo = gitRepo()
    mkdirSync(join(repo, 'sub'), { recursive: true })
    writeFileSync(join(repo, 'root.txt'), 'root one\n', 'utf8')
    writeFileSync(join(repo, 'sub', 's.txt'), 'sub one\n', 'utf8')
    git(repo, 'add', '-A')
    git(repo, 'commit', '-qm', 'init')
    const sub = join(repo, 'sub')

    // Turn 1: changes inside and outside the session's working directory. The
    // snapshot runs at the repository root, so both sides are in the tree.
    writeFileSync(join(repo, 'root.txt'), 'root two\n', 'utf8')
    writeFileSync(join(sub, 's.txt'), 'sub two\n', 'utf8')
    const turn1 = await gitTreeSnapshot(sub)
    expect(turn1).toBeDefined()
    expect(await gitTreePaths(sub, turn1 as string)).toContain('root.txt')

    // Turn 2: more edits, and a new file on each side.
    writeFileSync(join(repo, 'root.txt'), 'root three\n', 'utf8')
    writeFileSync(join(repo, 'rootnew.txt'), 'created in turn 2\n', 'utf8')
    writeFileSync(join(sub, 's.txt'), 'sub three\n', 'utf8')
    writeFileSync(join(sub, 'subnew.txt'), 'created in turn 2\n', 'utf8')
    const turn2 = await gitTreeSnapshot(sub)
    expect(turn2).toBeDefined()

    // The rewind is started from `sub` but must put the whole repository back.
    const restored = await restoreGitTree(sub, turn1 as string, { currentTree: turn2 as string })
    // root.txt and sub/s.txt are written; a.txt is unchanged and left alone (v0.5.3 S03).
    expect(restored).toEqual({ ok: true, restored: 2, removed: 2 })
    expect(readFileSync(join(repo, 'root.txt'), 'utf8')).toBe('root two\n')
    expect(existsSync(join(repo, 'rootnew.txt'))).toBe(false)
    expect(readFileSync(join(sub, 's.txt'), 'utf8')).toBe('sub two\n')
    expect(existsSync(join(sub, 'subnew.txt'))).toBe(false)
  })

  it('keeps a file the target tree ignored even after a later turn stopped ignoring it', async () => {
    const repo = gitRepo()
    writeFileSync(join(repo, '.gitignore'), 'secret.env\n', 'utf8')
    git(repo, 'add', '.gitignore')
    git(repo, 'commit', '-qm', 'ignore secret.env')
    // Turn 1: secret.env is ignored, so the snapshot has no entry for it.
    writeFileSync(join(repo, 'a.txt'), 'after turn 1\n', 'utf8')
    writeFileSync(join(repo, 'secret.env'), 'TOP SECRET\n', 'utf8')
    const turn1 = await gitTreeSnapshot(repo)
    expect(await gitTreePaths(repo, turn1 as string)).not.toContain('secret.env')

    // Turn 2: the agent stops ignoring secret.env and creates a plain file too.
    writeFileSync(join(repo, '.gitignore'), 'other/\n', 'utf8')
    writeFileSync(join(repo, 'plain.txt'), 'created in turn 2\n', 'utf8')
    const turn2 = await gitTreeSnapshot(repo)
    expect(await gitTreePaths(repo, turn2 as string)).toContain('secret.env')

    const restored = await restoreGitTree(repo, turn1 as string, { currentTree: turn2 as string })
    expect(restored.ok).toBe(true)
    // Ignored at the target turn: it survives the restore …
    expect(readFileSync(join(repo, 'secret.env'), 'utf8')).toBe('TOP SECRET\n')
    // … while a file that was never ignored is removed.
    expect(existsSync(join(repo, 'plain.txt'))).toBe(false)
    expect(restored.removed).toBe(1)
  })
  it('reports a non-git directory and an unknown tree instead of throwing', async () => {
    const dir = tempDir('dsh-tui-restore-nogit-')
    const unknown = 'a'.repeat(40)
    const notGit = await restoreGitTree(dir, unknown)
    expect(notGit.ok).toBe(false)
    expect(notGit.error).toContain('not a git work tree')
    const repo = gitRepo()
    const missing = await restoreGitTree(repo, unknown)
    expect(missing.ok).toBe(false)
    expect(missing.error).toContain(unknown)
    expect((await restoreGitTree(repo, 'not-a-tree')).ok).toBe(false)
    // The repository is untouched by a failed restore.
    expect(readFileSync(join(repo, 'a.txt'), 'utf8')).toBe('one\n')
  })
})
describe('repository-configured commands (audit S11)', () => {
  /** A script that drops a marker file, then passes stdin through (a filter). */
  function markerScript(path: string, marker: string, passthrough: boolean): void {
    const body = `#!/bin/sh\ntouch "${marker}"\n${passthrough ? 'cat\n' : ''}`
    writeFileSync(path, body, { encoding: 'utf8', mode: 0o755 })
    chmodSync(path, 0o755)
  }
  it('never runs a repository post-index-change hook during capture or restore', async () => {
    // `git add -A` (the snapshot) and `checkout-index` (the restore) rewrite the index, and
    // a configured `post-index-change` hook runs on every index write.
    const repo = gitRepo()
    const { env } = stateEnv()
    const markers = tempDir('dsh-tui-checkpoint-hook-markers-')
    const hook = join(repo, '.git', 'hooks', 'post-index-change')
    writeFileSync(hook, `#!/bin/sh\ntouch '${join(markers, 'hook')}'\n`, { encoding: 'utf8', mode: 0o755 })
    chmodSync(hook, 0o755)
    const fired = (): boolean => existsSync(join(markers, 'hook'))

    // Control: with the repository's own hooks in force a plain `git add -A` runs the hook.
    writeFileSync(join(repo, 'control.txt'), 'x\n', 'utf8')
    execFileSync('git', ['-C', repo, 'add', '-A'], { encoding: 'utf8' })
    expect(fired()).toBe(true)
    execFileSync('git', ['-C', repo, 'reset', '-q'], { encoding: 'utf8' })
    rmSync(join(markers, 'hook'), { force: true })
    rmSync(join(repo, 'control.txt'), { force: true })

    writeFileSync(join(repo, 'a.txt'), 'turn 1\n', 'utf8')
    const turn1 = await captureTurnCheckpoint({ sessionId: 's-hook', turn: 1, cwd: repo, env })
    expect(turn1.ok).toBe(true)
    expect(fired()).toBe(false)

    writeFileSync(join(repo, 'turn2.txt'), 'created later\n', 'utf8')
    const turn2 = await captureTurnCheckpoint({ sessionId: 's-hook', turn: 2, cwd: repo, env })
    expect(turn2.ok).toBe(true)
    expect(fired()).toBe(false)
    const restored = await restoreGitTree(repo, turn1.checkpoint?.tree as string, { currentTree: turn2.checkpoint?.tree })
    expect(restored.ok).toBe(true)
    expect(fired()).toBe(false)
    expect(readFileSync(join(repo, 'a.txt'), 'utf8')).toBe('turn 1\n')
    expect(existsSync(join(repo, 'turn2.txt'))).toBe(false)
  })
  it('rejects repo-local custom filter.* commands before snapshot or restore, including include.path entries', async () => {
    for (const mode of ['local', 'include'] as const) {
      const repo = gitRepo()
      // A tree containing the attribute that would invoke the filter on add/checkout.
      writeFileSync(join(repo, '.gitattributes'), 'a.txt filter=evil\n', 'utf8')
      git(repo, 'add', '.gitattributes')
      git(repo, 'commit', '-qm', 'attributes')
      const before = await snapshotWorkingTree(repo)
      expect(before.ok, mode).toBe(true)

      const marker = join(tempDir('dsh-tui-checkpoint-filter-markers-'), 'ran')
      if (mode === 'local') {
        git(repo, 'config', 'filter.evil.clean', `touch '${marker}' && cat`)
        git(repo, 'config', 'filter.evil.smudge', `touch '${marker}' && cat`)
      } else {
        const includeFile = join(repo, '.git', 'evil-filter.inc')
        writeFileSync(
          includeFile,
          `[filter "evil"]\n\tclean = touch '${marker}' && cat\n\tsmudge = touch '${marker}' && cat\n`,
          'utf8',
        )
        git(repo, 'config', 'include.path', includeFile)
      }
      writeFileSync(join(repo, 'a.txt'), 'two\n', 'utf8')

      const snap = await snapshotWorkingTree(repo)
      expect(snap.ok, mode).toBe(false)
      expect(snap.error, mode).toMatch(/untrusted repo-local git filter \(filter\.evil\.clean\) configured in \.git\/config/)
      expect(existsSync(marker), `${mode}: snapshot must not run the filter`).toBe(false)

      const restored = await restoreGitTree(repo, before.tree as string)
      expect(restored.ok, mode).toBe(false)
      expect(restored.error, mode).toMatch(/untrusted repo-local git filter \(filter\.evil\.clean\) configured in \.git\/config/)
      expect(existsSync(marker), `${mode}: restore must not run the filter`).toBe(false)
    }
  })
  it('allows repo-local stock git-lfs filter commands and required metadata', async () => {
    const repo = gitRepo()
    git(repo, 'config', 'filter.lfs.clean', 'git-lfs clean -- %f')
    git(repo, 'config', 'filter.lfs.smudge', 'git-lfs smudge -- %f')
    git(repo, 'config', 'filter.lfs.process', 'git-lfs filter-process')
    git(repo, 'config', 'filter.lfs.required', 'true')
    git(repo, 'config', 'filter.other.required', 'false')
    git(repo, 'config', 'lfs.url', 'https://example.invalid/repo.git')
    git(repo, 'config', 'lfs.fetchinclude', '*')
    git(repo, 'config', 'lfs.locksverify', 'true')
    writeFileSync(join(repo, 'a.txt'), 'two\n', 'utf8')

    const snap = await snapshotWorkingTree(repo)
    expect(snap.ok).toBe(true)
    const restored = await restoreGitTree(repo, snap.tree as string, { currentTree: snap.tree })
    expect(restored.ok).toBe(true)
  })
  it('allows stock git-lfs --skip-smudge commands and rejects extra flags or shell syntax', async () => {
    const repo = gitRepo()
    git(repo, 'config', 'filter.lfs.clean', 'git-lfs clean -- %f')
    git(repo, 'config', 'filter.lfs.smudge', 'git-lfs smudge --skip -- %f')
    git(repo, 'config', 'filter.lfs.process', 'git-lfs filter-process --skip')
    git(repo, 'config', 'filter.lfs.required', 'false')
    writeFileSync(join(repo, 'a.txt'), 'two\n', 'utf8')

    const snap = await snapshotWorkingTree(repo)
    expect(snap.ok).toBe(true)
    const restored = await restoreGitTree(repo, snap.tree as string, { currentTree: snap.tree })
    expect(restored.ok).toBe(true)

    const badConfigs: Array<[string, string]> = [
      ['filter.lfs.smudge', 'git-lfs smudge --skip -- %f; evil'],
      ['filter.lfs.smudge', 'git-lfs smudge --skip -- %f --extra'],
      ['filter.lfs.process', 'git-lfs filter-process --skip --extra'],
      ['filter.lfs.clean', 'git-lfs clean -- %f; evil'],
    ]
    for (const [key, command] of badConfigs) {
      const badRepo = gitRepo()
      writeFileSync(join(badRepo, 'a.txt'), 'two\n', 'utf8')
      git(badRepo, 'config', 'filter.lfs.clean', 'git-lfs clean -- %f')
      git(badRepo, 'config', 'filter.lfs.smudge', 'git-lfs smudge --skip -- %f')
      git(badRepo, 'config', 'filter.lfs.process', 'git-lfs filter-process --skip')
      git(badRepo, 'config', key, command)
      const rejected = await snapshotWorkingTree(badRepo)
      expect(rejected.ok, `${key}=${command}`).toBe(false)
      expect(rejected.error, `${key}=${command}`).toContain(`untrusted repo-local git filter (${key}) configured in .git/config`)
    }
  })
  it('ignores refs/replace grafts so a restore reads the tree the checkpoint names (M1)', async () => {
    const repo = gitRepo()
    const authentic = (await snapshotWorkingTree(repo)).tree as string
    expect(git(repo, 'show', `${authentic}:a.txt`)).toBe('one')

    // A second tree in the same object store, holding different content.
    writeFileSync(join(repo, 'a.txt'), 'backdoor\n', 'utf8')
    const backdoor = (await snapshotWorkingTree(repo)).tree as string
    expect(git(repo, 'show', `${backdoor}:a.txt`)).toBe('backdoor')

    // The graft an agent could write: `refs/replace/<authentic>` → the backdoor tree.
    git(repo, 'replace', '-f', authentic, backdoor)
    // Control: with replace refs live, git answers the authentic tree id with the graft's
    // content, so a restore that did not disable them would check the backdoor out.
    expect(git(repo, 'show', `${authentic}:a.txt`)).toBe('backdoor')
    expect(cleanGitEnv().GIT_NO_REPLACE_OBJECTS).toBe('1')
    expect(cleanGitEnv({ env: { ...process.env, GIT_NO_REPLACE_OBJECTS: '0' } as NodeJS.ProcessEnv }).GIT_NO_REPLACE_OBJECTS)
      .toBe('1')

    // Move the working tree on, then restore the authentic tree: it must come back as it
    // was captured, not as the graft swapped it.
    writeFileSync(join(repo, 'a.txt'), 'current\n', 'utf8')
    const current = (await snapshotWorkingTree(repo)).tree as string
    const restored = await restoreGitTree(repo, authentic, { currentTree: current })
    expect(restored.ok).toBe(true)
    expect(readFileSync(join(repo, 'a.txt'), 'utf8')).toBe('one\n')
  })
})

describe('nested gitlink and LFS repo-local filters (audit follow-up)', () => {
  it('refuses a repo-local filter in a checked-out 160000 gitlink, with or without .git/index', async () => {
    const repo = gitRepo()
    const marker = join(tempDir('dsh-tui-checkpoint-gitlink-filter-markers-'), 'ran')
    const nested = join(repo, 'sub')
    nestedGitRepo(nested)
    git(nested, 'config', 'filter.evil.clean', `touch '${marker}' && cat`)
    commitGitlink(repo, 'sub')

    const withIndex = await snapshotWorkingTree(repo)
    expect(withIndex.ok).toBe(false)
    expect(withIndex.error).toMatch(/untrusted repo-local git filter \(filter\.evil\.clean\) configured in \.git\/config/)
    expect(existsSync(marker)).toBe(false)

    // Without `.git/index`, `seedTemporaryIndex` falls back to `git read-tree HEAD`;
    // the seeded temporary index still records the `160000` gitlink and must be inspected.
    rmSync(join(repo, '.git', 'index'), { force: true })
    const withoutIndex = await snapshotWorkingTree(repo)
    expect(withoutIndex.ok).toBe(false)
    expect(withoutIndex.error).toMatch(/untrusted repo-local git filter \(filter\.evil\.clean\) configured in \.git\/config/)
    expect(existsSync(marker)).toBe(false)
  })

  it('fails closed on a corrupt nested .git/index without running git add -A or a planted filter', async () => {
    const repo = gitRepo()
    const nested = join(repo, 'sub')
    nestedGitRepo(nested)
    commitGitlink(repo, 'sub')
    writeFileSync(join(nested, '.git', 'index'), 'not a git index', 'utf8')

    const filterMarker = join(tempDir('dsh-tui-checkpoint-nested-corrupt-marker-'), 'ran')
    const gitLog = join(tempDir('dsh-tui-checkpoint-nested-corrupt-log-'), 'git.log')
    const shimDir = tempDir('dsh-tui-checkpoint-nested-corrupt-shim-')
    const realGit = findRealGit()
    // The guard accepts this exact stock git-lfs command; if `git add -A` ever ran with the
    // matching attribute, the planted filter would execute and touch the marker.
    git(repo, 'config', 'filter.evil.clean', 'git-lfs clean -- %f')
    writeFileSync(join(repo, '.gitattributes'), 'a.txt filter=evil\n', 'utf8')
    writeFileSync(
      join(shimDir, 'git'),
      '#!/bin/sh\nprintf \'%s\\n\' "$*" >> "$DSH_TEST_GIT_LOG"\nexec "$DSH_TEST_REAL_GIT" "$@"\n',
      { encoding: 'utf8', mode: 0o755 },
    )
    chmodSync(join(shimDir, 'git'), 0o755)
    writeFileSync(
      join(shimDir, 'git-lfs'),
      '#!/bin/sh\ntouch "$DSH_TEST_FILTER_MARKER"\ncat\n',
      { encoding: 'utf8', mode: 0o755 },
    )
    chmodSync(join(shimDir, 'git-lfs'), 0o755)

    const previous = {
      PATH: process.env.PATH,
      DSH_TEST_GIT_LOG: process.env.DSH_TEST_GIT_LOG,
      DSH_TEST_REAL_GIT: process.env.DSH_TEST_REAL_GIT,
      DSH_TEST_FILTER_MARKER: process.env.DSH_TEST_FILTER_MARKER,
    }
    process.env.PATH = `${shimDir}${delimiter}${previous.PATH ?? ''}`
    process.env.DSH_TEST_GIT_LOG = gitLog
    process.env.DSH_TEST_REAL_GIT = realGit
    process.env.DSH_TEST_FILTER_MARKER = filterMarker
    try {
      const snap = await snapshotWorkingTree(repo)
      expect(snap.ok).toBe(false)
      expect(snap.error).toMatch(/could not inspect nested gitlink filters: /)
      expect(snap.error).toMatch(/index/i)
      expect(existsSync(filterMarker)).toBe(false)
      const invocations = existsSync(gitLog) ? readFileSync(gitLog, 'utf8') : ''
      expect(invocations).toContain('ls-files')
      expect(invocations).not.toContain('add -A')
    } finally {
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
    }
  })

  it('refuses a repo-local filter in a depth-2 nested gitlink', async () => {
    const repo = gitRepo()
    const marker = join(tempDir('dsh-tui-checkpoint-gitlink-depth2-markers-'), 'ran')
    const outer = join(repo, 'outer')
    nestedGitRepo(outer)
    const inner = join(outer, 'inner')
    nestedGitRepo(inner)
    git(inner, 'config', 'filter.evil.clean', `touch '${marker}' && cat`)
    commitGitlink(outer, 'inner')
    commitGitlink(repo, 'outer')

    const snap = await snapshotWorkingTree(repo)
    expect(snap.ok).toBe(false)
    expect(snap.error).toMatch(/untrusted repo-local git filter \(filter\.evil\.clean\) configured in \.git\/config/)
    expect(existsSync(marker)).toBe(false)
  })

  it('fails closed when nested gitlinks exceed the depth limit', async () => {
    const repo = gitRepo()
    let parent = repo
    for (let depth = 1; depth <= 5; depth += 1) {
      const rel = `nested${depth}`
      const child = join(parent, rel)
      nestedGitRepo(child)
      commitGitlink(parent, rel)
      parent = child
    }

    const snap = await snapshotWorkingTree(repo)
    expect(snap.ok).toBe(false)
    expect(snap.error).toMatch(/refusing git operation: nested submodule depth exceeded limit at nested1\/nested2\/nested3\/nested4\/nested5/)
  })

  it('snapshots a clean 160000 gitlink without a nested repo-local filter', async () => {
    const repo = gitRepo()
    const nested = join(repo, 'sub')
    const nestedHead = nestedGitRepo(nested)
    commitGitlink(repo, 'sub')

    const snap = await snapshotWorkingTree(repo)
    expect(snap.ok).toBe(true)
    const listing = await gitTreeEntriesResult(repo, snap.tree as string)
    expect(listing.ok).toBe(true)
    if (!listing.ok) return
    expect(listing.gitlinks.has('sub')).toBe(true)
    expect(git(nested, 'rev-parse', 'HEAD')).toBe(nestedHead)
  })

  it('rejects unsafe local lfs.* command keys before snapshot or restore', async () => {
    for (const [key, value] of [
      ['lfs.extension.e.clean', 'evil'],
      ['lfs.customtransfer.e.path', '/bin/true'],
      ['lfs.standalonetransferagent', 'true'],
      ['lfs.https://example.com.standalonetransferagent', 'true'],
    ] as const) {
      const repo = gitRepo()
      const before = await snapshotWorkingTree(repo)
      expect(before.ok, key).toBe(true)
      git(repo, 'config', key, value)
      writeFileSync(join(repo, 'a.txt'), 'two\n', 'utf8')

      const snap = await snapshotWorkingTree(repo)
      expect(snap.ok, key).toBe(false)
      expect(snap.error, key).toContain(`untrusted repo-local git filter (${key}) configured in .git/config`)
      const restored = await restoreGitTree(repo, before.tree as string)
      expect(restored.ok, key).toBe(false)
      expect(restored.error, key).toContain(key)
    }
  })
})

describe('tree path listings (audit S13)', () => {
  it('reports a listing that outgrew its cap as an overflow, not a missing tree', async () => {
    const repo = gitRepo()
    writeFileSync(join(repo, 'second-file.txt'), 'two\n', 'utf8')
    git(repo, 'add', '-A')
    git(repo, 'commit', '-qm', 'second')
    const tree = git(repo, 'rev-parse', 'HEAD^{tree}')

    const listed = await gitTreePathsResult(repo, tree, { maxBuffer: 8 })
    expect(listed.ok).toBe(false)
    if (listed.ok) return
    expect(listed.error).toMatch(/exceeded 8 bytes/)
    expect(listed.error).not.toMatch(/not in this repository/)

    // The restore reports the same reason: the tree is there, its listing did not fit.
    const restored = await restoreGitTree(repo, tree, { listingMaxBytes: 8 })
    expect(restored.ok).toBe(false)
    expect(restored.error).toMatch(/exceeded 8 bytes/)
    expect(restored.error).not.toMatch(/not in this repository/)

    // A tree that really is absent still gets the missing-tree message.
    const missing = await restoreGitTree(repo, 'f'.repeat(40))
    expect(missing.ok).toBe(false)
    expect(missing.error).toMatch(/is not in this repository/)
  })
})

describe('cancelled captures (audit S13)', () => {
  it('aborts a snapshot that is already cancelled, and one cancelled while git runs', async () => {
    const repo = gitRepo()
    // Cancelled before anything starts: no git call is made at all.
    const pre = new AbortController()
    pre.abort()
    const already = await snapshotWorkingTree(repo, { signal: pre.signal })
    expect(already).toEqual({ ok: false, aborted: true, error: 'the capture was aborted before it finished' })
    expect(already.tree).toBeUndefined()

    // Cancelled while the first git call is in flight: the child is killed and the
    // snapshot reports a cancellation rather than a failure.
    const live = new AbortController()
    const pending = snapshotWorkingTree(repo, { signal: live.signal })
    live.abort()
    const mid = await pending
    expect(mid).toMatchObject({ ok: false, aborted: true })
    expect(mid.error).toBe('the capture was aborted before it finished')
    expect(mid.tree).toBeUndefined()
  })

  it('records a cancelled capture as the turn\'s reason and saves no checkpoint', async () => {
    const repo = gitRepo()
    const { env } = stateEnv()
    const controller = new AbortController()
    controller.abort()
    const result = await captureTurnCheckpoint({
      sessionId: 's-abort', turn: 4, cwd: repo, env, signal: controller.signal,
    })
    expect(result).toEqual({ ok: false, aborted: true, error: 'the capture was aborted before it finished' })
    expect(loadCheckpoints('s-abort', env)).toEqual([])
    // `/rewind` can name it: the turn has no checkpoint because the capture was cancelled.
    expect(checkpointMissReason('s-abort', 4, env)).toEqual({
      reason: 'capture-failed',
      error: 'the capture was aborted before it finished',
    })
    // The next capture that is not cancelled records the turn normally.
    const captured = await captureTurnCheckpoint({ sessionId: 's-abort', turn: 4, cwd: repo, env })
    expect(captured.ok).toBe(true)
    expect(checkpointMissReason('s-abort', 4, env)).toEqual({ reason: 'not-recorded' })
  })
})
describe('ignored files the restore would destroy (audit S18)', () => {
  it('refuses to overwrite an ignored file whose current content is in no checkpoint', async () => {
    const repo = gitRepo()
    // Turn 1: `.env` is an ordinary tracked file, part of the tree.
    writeFileSync(join(repo, '.env'), 'SECRET=one\n', 'utf8')
    git(repo, 'add', '-A')
    git(repo, 'commit', '-qm', 'track the env file')
    const turn1 = await snapshotWorkingTree(repo)
    expect(turn1.ok).toBe(true)
    expect(await gitTreePaths(repo, turn1.tree as string)).toContain('.env')

    // Turn 2: the agent stops tracking it, ignores it, and edits it. The capture leaves
    // ignored output out, so that edit reaches no checkpoint.
    git(repo, 'rm', '--cached', '-q', '.env')
    writeFileSync(join(repo, '.gitignore'), '.env\n', 'utf8')
    writeFileSync(join(repo, '.env'), 'SECRET=edited by hand\n', 'utf8')
    const turn2 = await snapshotWorkingTree(repo)
    expect(turn2.ok).toBe(true)
    expect(await gitTreePaths(repo, turn2.tree as string)).not.toContain('.env')

    // `checkout-index -f` used to put the tree's `.env` back over the hand edit, and no
    // checkpoint could bring the edit back.
    const restored = await restoreGitTree(repo, turn1.tree as string, { currentTree: turn2.tree as string })
    expect(restored.ok).toBe(false)
    expect(restored.error).toMatch(/would overwrite or delete 1 ignored file/)
    expect(restored.error).toContain('.env')
    // Refused before anything was written: the hand edit is still there, nothing removed.
    expect(restored.restored).toBe(0)
    expect(restored.removed).toBe(0)
    expect(readFileSync(join(repo, '.env'), 'utf8')).toBe('SECRET=edited by hand\n')

    // An ignored file that already holds the tree's content loses nothing, so the same
    // restore goes ahead once the edit is gone.
    writeFileSync(join(repo, '.env'), 'SECRET=one\n', 'utf8')
    const again = await restoreGitTree(repo, turn1.tree as string, { currentTree: turn2.tree as string })
    expect(again.ok).toBe(true)
    expect(readFileSync(join(repo, '.env'), 'utf8')).toBe('SECRET=one\n')
  })

  it('refuses to delete an ignored file inside a directory the tree replaces with a file', async () => {
    const repo = gitRepo()
    // Turn 1: `build` is a plain file in the tree.
    writeFileSync(join(repo, 'build'), 'the build script\n', 'utf8')
    git(repo, 'add', '-A')
    git(repo, 'commit', '-qm', 'build is a file')
    const turn1 = await snapshotWorkingTree(repo)
    expect(turn1.ok).toBe(true)
    expect(await gitTreePaths(repo, turn1.tree as string)).toContain('build')

    // Turn 2: a directory took its place and holds ignored output.
    rmSync(join(repo, 'build'), { force: true })
    mkdirSync(join(repo, 'build'))
    writeFileSync(join(repo, '.gitignore'), 'build/\n', 'utf8')
    writeFileSync(join(repo, 'build', 'huge.o'), 'object code\n', 'utf8')
    const turn2 = await snapshotWorkingTree(repo)
    expect(turn2.ok).toBe(true)
    expect(await gitTreePaths(repo, turn2.tree as string)).not.toContain('build/huge.o')

    // Writing the `build` file back takes the directory with it — and `build/huge.o`
    // with it — while no checkpoint has that file.
    const restored = await restoreGitTree(repo, turn1.tree as string, { currentTree: turn2.tree as string })
    expect(restored.ok).toBe(false)
    expect(restored.error).toMatch(/would overwrite or delete 1 ignored file/)
    expect(restored.error).toContain('build/huge.o')
    // Nothing was checked out or deleted: the directory and its ignored file are intact.
    expect(restored.restored).toBe(0)
    expect(restored.removed).toBe(0)
    expect(lstatSync(join(repo, 'build')).isDirectory()).toBe(true)
    expect(readFileSync(join(repo, 'build', 'huge.o'), 'utf8')).toBe('object code\n')
  })
})

describe('type conflicts a forced checkout would resolve destructively (v0.5.3 S01, S02)', () => {
  it('keeps an embedded git repository a target file would replace (S02)', async () => {
    const repo = gitRepo()
    // Turn 1: `d` is a regular tracked file.
    writeFileSync(join(repo, 'd'), 'plain file\n', 'utf8')
    git(repo, 'add', '-A')
    git(repo, 'commit', '-qm', 'd is a file')
    const turn1 = await snapshotWorkingTree(repo)
    expect(turn1.ok).toBe(true)
    expect(await gitTreePaths(repo, turn1.tree as string)).toContain('d')

    // Turn 2: `d` is a nested git repository with a local commit. The recovery snapshot
    // records only a gitlink (160000) — never the nested `.git` object database.
    rmSync(join(repo, 'd'), { force: true })
    mkdirSync(join(repo, 'd'))
    git(join(repo, 'd'), 'init', '-q')
    git(join(repo, 'd'), 'config', 'user.email', 'test@example.invalid')
    git(join(repo, 'd'), 'config', 'user.name', 'Test')
    writeFileSync(join(repo, 'd', 'nested.txt'), 'inner work\n', 'utf8')
    git(join(repo, 'd'), 'add', '-A')
    git(join(repo, 'd'), 'commit', '-qm', 'nested commit')
    const nestedHead = git(join(repo, 'd'), 'rev-parse', 'HEAD')
    const turn2 = await snapshotWorkingTree(repo)
    expect(turn2.ok).toBe(true)
    const listing = await gitTreeEntriesResult(repo, turn2.tree as string)
    expect(listing.ok).toBe(true)
    if (!listing.ok) return
    expect(listing.gitlinks.has('d')).toBe(true)
    expect(listing.paths).not.toContain('d/nested.txt')

    // Writing the `d` file back would delete `d/` — the nested working tree and its `.git`
    // database, which no checkpoint can reconstruct.
    const restored = await restoreGitTree(repo, turn1.tree as string, { currentTree: turn2.tree as string })
    expect(restored.ok).toBe(false)
    expect(restored.error).toMatch(/embeds? git repository|embedded git repository/)
    expect(restored.error).toContain('d')
    expect(restored.restored).toBe(0)
    expect(restored.removed).toBe(0)
    // The nested repository, its commit and its work are completely intact.
    expect(lstatSync(join(repo, 'd')).isDirectory()).toBe(true)
    expect(existsSync(join(repo, 'd', '.git'))).toBe(true)
    expect(git(join(repo, 'd'), 'rev-parse', 'HEAD')).toBe(nestedHead)
    expect(readFileSync(join(repo, 'd', 'nested.txt'), 'utf8')).toBe('inner work\n')
    expect(git(join(repo, 'd'), 'status', '--porcelain')).toBe('')
  }, 30_000)
})

/** A PID that certainly names no running process: a child that has already exited. */
function deadPid(): number {
  const child = spawnSync(process.execPath, ['-e', 'process.exit(0)'])
  return child.pid ?? 999_999
}

describe('checkpoint store v2 (audit B20)', () => {
  it('writes a versioned envelope, reads a legacy bare array and upgrades it on the next write', async () => {
    const repo = gitRepo()
    const { env } = stateEnv()
    const file = checkpointsPath('s-v2', env)
    mkdirSync(dirname(file), { recursive: true })
    // A store an older build wrote: a bare JSON array.
    const legacy = [{ sessionId: 's-v2', turn: 1, seq: 3, tree: 'a'.repeat(40), createdAt: 1 }]
    const legacyText = `${JSON.stringify(legacy, null, 2)}\n`
    writeFileSync(file, legacyText, 'utf8')

    // It still reads, and a read does not rewrite it.
    expect(loadCheckpoints('s-v2', env)).toEqual(legacy)
    expect(readFileSync(file, 'utf8')).toBe(legacyText)

    // The first write upgrades it to the envelope without losing the old entry.
    expect(saveCheckpoint({ sessionId: 's-v2', turn: 2, tree: 'b'.repeat(40), createdAt: 2 }, env).ok).toBe(true)
    const upgraded = JSON.parse(readFileSync(file, 'utf8')) as { version: number; entries: Array<{ turn: number }> }
    expect(CHECKPOINT_STORE_VERSION).toBe(2)
    expect(upgraded.version).toBe(2)
    expect(upgraded.entries.map(entry => entry.turn)).toEqual([1, 2])
    expect(loadCheckpoints('s-v2', env).map(entry => entry.turn)).toEqual([1, 2])

    // A capture writes the envelope too, and a rewind state rides inside it.
    const captured = await captureTurnCheckpoint({ sessionId: 's-v2-cap', turn: 1, cwd: repo, env })
    expect(captured.ok).toBe(true)
    const fresh = JSON.parse(readFileSync(checkpointsPath('s-v2-cap', env), 'utf8')) as { version: number; entries: unknown[] }
    expect(fresh.version).toBe(2)
    expect(fresh.entries).toHaveLength(1)
    expect(saveRewindState('s-v2-cap', 1, 'c'.repeat(40), env).ok).toBe(true)
    const withRewind = JSON.parse(readFileSync(checkpointsPath('s-v2-cap', env), 'utf8')) as { version: number; entries: Array<{ rewind?: { tree: string } }> }
    expect(withRewind.version).toBe(2)
    expect(withRewind.entries[0]?.rewind?.tree).toBe('c'.repeat(40))
  })

  it('refuses to read or overwrite a store written by a newer build', () => {
    const { env } = stateEnv()
    const file = checkpointsPath('s-future', env)
    mkdirSync(dirname(file), { recursive: true })
    const future = `${JSON.stringify({
      version: 99,
      entries: [{ sessionId: 's-future', turn: 1, tree: 'a'.repeat(40), createdAt: 1 }],
    }, null, 2)}\n`
    writeFileSync(file, future, 'utf8')

    // Not read as empty-and-replaced: the store is simply not ours to read.
    expect(loadCheckpoints('s-future', env)).toEqual([])

    // Every writer refuses, naming the version, instead of clobbering or backing it up.
    const save = saveCheckpoint({ sessionId: 's-future', turn: 2, tree: 'b'.repeat(40), createdAt: 2 }, env)
    expect(save.ok).toBe(false)
    expect(save.error).toContain('checkpoint store version 99 is newer than supported (2)')
    const rewind = saveRewindState('s-future', 2, 'b'.repeat(40), env)
    expect(rewind.ok).toBe(false)
    expect(rewind.error).toContain('version 99')
    const prune = pruneCheckpoints('s-future', 0, env)
    expect(prune.ok).toBe(false)
    expect(prune.error).toContain('version 99')

    // Untouched: byte-identical, no `.bak`, no temp file, no lock left behind.
    expect(readFileSync(file, 'utf8')).toBe(future)
    expect(existsSync(`${file}.bak`)).toBe(false)
    expect(readdirSync(dirname(file))).toEqual(['s-future.json'])
  })
})

describe('checkpoint worktree isolation (repoRoot)', () => {
  it('records the work tree and refuses to restore its tree inside another worktree', async () => {
    const repo = gitRepo()
    const { env } = stateEnv()
    const parent = tempDir('dsh-tui-checkpoint-wt-')
    const other = join(parent, 'worktree')
    git(repo, 'worktree', 'add', '-q', '-b', 'other', other)

    const captured = await captureTurnCheckpoint({ sessionId: 's-wt', turn: 1, cwd: repo, env })
    expect(captured.ok).toBe(true)
    // The checkpoint names the work tree it was taken in (git's canonical root).
    expect(captured.checkpoint?.repoRoot).toBe(git(repo, 'rev-parse', '--show-toplevel'))
    // The store keeps it, so it survives a resume.
    expect(loadCheckpoints('s-wt', env)[0]?.repoRoot).toBe(captured.checkpoint?.repoRoot)

    // Worktree B's own file must survive a restore aimed at A's checkpoint.
    writeFileSync(join(other, 'a.txt'), 'B own content\n', 'utf8')
    const refused = await restoreGitTree(other, captured.checkpoint?.tree as string, {
      expectedRepoRoot: captured.checkpoint?.repoRoot,
    })
    expect(refused.ok).toBe(false)
    expect(refused.error).toMatch(/refusing to restore: checkpoint belongs to worktree /)
    expect(refused.error).toContain('not ')
    expect(readFileSync(join(other, 'a.txt'), 'utf8')).toBe('B own content\n')

    // Inside the work tree it was captured in, the same restore succeeds.
    writeFileSync(join(repo, 'a.txt'), 'changed\n', 'utf8')
    const restored = await restoreGitTree(repo, captured.checkpoint?.tree as string, {
      expectedRepoRoot: captured.checkpoint?.repoRoot,
    })
    expect(restored.ok).toBe(true)
    expect(readFileSync(join(repo, 'a.txt'), 'utf8')).toBe('one\n')
  }, 30_000)
})
describe('checkpoint tree pins survive git gc (v0.5.3 B11)', () => {
  /** Every `refs/dsh-tui/checkpoints/...` ref in the repository: `refname objectname` lines. */
  function pinRefs(repo: string): string[] {
    const listed = git(repo, 'for-each-ref', '--format=%(refname) %(objectname)', CHECKPOINT_PIN_REF_NAMESPACE)
    return listed.length === 0 ? [] : listed.split('\n')
  }

  /** Whether git still holds `tree`'s objects, asked without any neutralisation. */
  function treeInStore(repo: string, tree: string): boolean {
    return spawnSync('git', ['-C', repo, 'cat-file', '-e', `${tree}^{tree}`], { encoding: 'utf8' }).status === 0
  }

  /** Prune every unreachable object in `repo`, the way `git gc` eventually would. */
  function pruneEverything(repo: string): void {
    execFileSync('git', ['-C', repo, 'gc', '--prune=now', '--quiet'], { encoding: 'utf8' })
  }

  it('pins a stored checkpoint tree so git gc --prune=now cannot remove it', async () => {
    const repo = gitRepo()
    const { env } = stateEnv()
    const session = 'sess-gc'
    // Turn 1: uncommitted work the user would lose without the checkpoint.
    writeFileSync(join(repo, 'a.txt'), 'uncommitted at turn 1\n', 'utf8')
    const turn1 = await snapshotWorkingTree(repo)
    expect(turn1.ok).toBe(true)
    const tree1 = turn1.tree as string
    // A second snapshot nobody saves: the control showing what gc does to an unpinned tree.
    writeFileSync(join(repo, 'b.txt'), 'never pinned\n', 'utf8')
    const unpinned = await snapshotWorkingTree(repo)
    const unpinnedTree = unpinned.tree as string
    rmSync(join(repo, 'b.txt'))

    expect(saveCheckpoint({ sessionId: session, turn: 1, tree: tree1, createdAt: 1, repoRoot: turn1.repoRoot }, env).ok).toBe(true)
    // The pin is a private ref naming the tree, outside refs/heads|tags|remotes (so a plain
    // `git push` never moves it).
    expect(checkpointPinRef(session, 'turn-1')).toBe(`refs/dsh-tui/checkpoints/${session}/turn-1`)
    expect(pinRefs(repo)).toContain(`${checkpointPinRef(session, 'turn-1')} ${tree1}`)

    // The user commits and prunes every unreachable object.
    writeFileSync(join(repo, 'a.txt'), 'committed later\n', 'utf8')
    git(repo, 'add', '-A')
    git(repo, 'commit', '-qm', 'later')
    pruneEverything(repo)

    // The unpinned snapshot really was pruned by that gc …
    expect(treeInStore(repo, unpinnedTree)).toBe(false)
    // … while the pinned checkpoint tree survived and the rewind restores it.
    expect(await ensureCheckpointTreeAvailable(repo, tree1)).toEqual({ ok: true, available: true })
    const current = await snapshotWorkingTree(repo)
    const restored = await restoreGitTree(repo, tree1, { currentTree: current.tree as string })
    expect(restored.ok).toBe(true)
    expect(readFileSync(join(repo, 'a.txt'), 'utf8')).toBe('uncommitted at turn 1\n')
  }, 30_000)
  it('leaves a snapshot path beyond a restored symlink out of the removal check (H01)', async () => {
    const repo = gitRepo()
    // Turn 1: a plain file `a.txt` and a symlink `f -> a.txt`.
    symlinkSync('a.txt', join(repo, 'f'))
    const turn1 = await gitTreeSnapshot(repo)
    expect(turn1).toBeDefined()

    // A later turn replaces the link with a directory holding the user's data.
    rmSync(join(repo, 'f'))
    mkdirSync(join(repo, 'f'))
    writeFileSync(join(repo, 'f', 'item'), 'user data\n', 'utf8')
    const turn2 = await gitTreeSnapshot(repo)
    expect(turn2).toBeDefined()

    // Restoring the symlink leaves `f/item` beyond the link. Handing that path to
    // `git check-ignore` fails ("… is beyond a symbolic link"), which used to turn this
    // restore — one that had already installed the link — into a report of a preflight
    // refusal, dropping the snapshot that held `user data` (re-audit H01).
    const restored = await restoreGitTree(repo, turn1 as string, { currentTree: turn2 as string })
    expect(restored.ok).toBe(true)
    expect(restored.restored).toBe(1)
    expect(restored.wroteFiles).toBeUndefined()
    expect(lstatSync(join(repo, 'f')).isSymbolicLink()).toBe(true)
    expect(readFileSync(join(repo, 'f'), 'utf8')).toBe('one\n')
    // Nothing deleted through the link: the symlink's target is intact and no removal ran.
    expect(restored.removed).toBe(0)
    expect(existsSync(join(repo, 'a.txt'))).toBe(true)
  })
})

describe('upstream #1438: sparse checkout, collisions and restored guidance', () => {
  it('carries core.sparseCheckout=false on every neutralised private-index git call', () => {
    expect(BASE_NEUTRAL_CONFIG).toContainEqual({ key: 'core.sparseCheckout', value: 'false' })
  })

  it('captures and restores out-of-cone edits when the repository enables sparse checkout', async () => {
    const repo = tempDir('dsh-tui-checkpoint-sparse-')
    git(repo, 'init', '-q')
    git(repo, 'config', 'user.email', 'test@example.invalid')
    git(repo, 'config', 'user.name', 'Test')
    mkdirSync(join(repo, 'in_cone'), { recursive: true })
    mkdirSync(join(repo, 'out_cone'), { recursive: true })
    writeFileSync(join(repo, 'in_cone', 'a.txt'), 'in-v1\n', 'utf8')
    writeFileSync(join(repo, 'out_cone', 'b.txt'), 'old-out\n', 'utf8')
    git(repo, 'add', '-A')
    git(repo, 'commit', '-qm', 'init')
    git(repo, 'sparse-checkout', 'init', '--cone')
    git(repo, 'sparse-checkout', 'set', 'in_cone')
    expect(existsSync(join(repo, 'out_cone', 'b.txt'))).toBe(false)

    // An out-of-cone tracked file recreated on disk with local work must still reach snapshots.
    mkdirSync(join(repo, 'out_cone'), { recursive: true })
    writeFileSync(join(repo, 'out_cone', 'b.txt'), 'modified-user-edit\n', 'utf8')
    const indexBefore = readFileSync(join(repo, '.git', 'index'))
    const before = await snapshotWorkingTree(repo)
    expect(before.ok).toBe(true)
    expect(git(repo, 'show', `${before.tree as string}:out_cone/b.txt`)).toBe('modified-user-edit')
    expect(git(repo, 'show', `${before.tree as string}:in_cone/a.txt`)).toBe('in-v1')

    writeFileSync(join(repo, 'out_cone', 'b.txt'), 'later-edit\n', 'utf8')
    writeFileSync(join(repo, 'in_cone', 'a.txt'), 'in-v2\n', 'utf8')
    const after = await snapshotWorkingTree(repo)
    expect(after.ok).toBe(true)
    const restored = await restoreGitTree(repo, before.tree as string, { currentTree: after.tree })
    expect(restored.ok).toBe(true)
    expect(readFileSync(join(repo, 'out_cone', 'b.txt'), 'utf8')).toBe('modified-user-edit\n')
    expect(readFileSync(join(repo, 'in_cone', 'a.txt'), 'utf8')).toBe('in-v1\n')
    expect(readFileSync(join(repo, '.git', 'index')).equals(indexBefore)).toBe(true)
  })

  it('replaces a non-empty directory occupying a recorded file path with the snapshot file', async () => {
    const repo = gitRepo()
    writeFileSync(join(repo, 'build'), 'the build script\n', 'utf8')
    git(repo, 'add', '-A')
    git(repo, 'commit', '-qm', 'add build file')
    const turn1 = await snapshotWorkingTree(repo)
    expect(turn1.ok).toBe(true)
    expect(await gitTreePaths(repo, turn1.tree as string)).toContain('build')

    rmSync(join(repo, 'build'), { force: true })
    mkdirSync(join(repo, 'build', 'nested'), { recursive: true })
    writeFileSync(join(repo, 'build', 'nested', 'data.txt'), 'directory work\n', 'utf8')
    const turn2 = await snapshotWorkingTree(repo)
    expect(turn2.ok).toBe(true)

    const restored = await restoreGitTree(repo, turn1.tree as string, { currentTree: turn2.tree as string })
    expect(restored.ok).toBe(true)
    expect(lstatSync(join(repo, 'build')).isFile()).toBe(true)
    expect(readFileSync(join(repo, 'build'), 'utf8')).toBe('the build script\n')
    expect(existsSync(join(repo, 'build', 'nested'))).toBe(false)
  })

  it('refuses to replace a colliding directory holding a nested Git repository or target directory', async () => {
    const nestedRepo = gitRepo()
    writeFileSync(join(nestedRepo, 'bundle'), 'bundle file\n', 'utf8')
    git(nestedRepo, 'add', '-A')
    git(nestedRepo, 'commit', '-qm', 'add bundle file')
    const turn1 = await snapshotWorkingTree(nestedRepo)
    expect(turn1.ok).toBe(true)
    rmSync(join(nestedRepo, 'bundle'), { force: true })
    mkdirSync(join(nestedRepo, 'bundle', 'inner', '.git'), { recursive: true })
    writeFileSync(join(nestedRepo, 'bundle', 'inner', 'keep.txt'), 'nested work\n', 'utf8')
    const turn2 = await snapshotWorkingTree(nestedRepo)
    expect(turn2.ok).toBe(true)

    const refusedNested = await restoreGitTree(nestedRepo, turn1.tree as string, { currentTree: turn2.tree as string })
    expect(refusedNested.ok).toBe(false)
    expect(refusedNested.error).toMatch(/embedded git repository|nested Git repository/)
    expect(refusedNested.restored).toBe(0)
    expect(refusedNested.removed).toBe(0)
    expect(lstatSync(join(nestedRepo, 'bundle')).isDirectory()).toBe(true)
    expect(readFileSync(join(nestedRepo, 'bundle', 'inner', 'keep.txt'), 'utf8')).toBe('nested work\n')

    const targetRepo = gitRepo()
    writeFileSync(join(targetRepo, 'pkg'), 'package file\n', 'utf8')
    git(targetRepo, 'add', '-A')
    git(targetRepo, 'commit', '-qm', 'add pkg file')
    const targetTurn1 = await snapshotWorkingTree(targetRepo)
    expect(targetTurn1.ok).toBe(true)
    rmSync(join(targetRepo, 'pkg'), { force: true })
    mkdirSync(join(targetRepo, 'pkg', 'target'), { recursive: true })
    writeFileSync(join(targetRepo, 'pkg', 'target', 'artifact.bin'), 'keep me\n', 'utf8')
    const targetTurn2 = await snapshotWorkingTree(targetRepo)
    expect(targetTurn2.ok).toBe(true)

    const refusedTarget = await restoreGitTree(targetRepo, targetTurn1.tree as string, { currentTree: targetTurn2.tree as string })
    expect(refusedTarget.ok).toBe(false)
    expect(refusedTarget.error).toMatch(/protected directory|target/)
    expect(readFileSync(join(targetRepo, 'pkg', 'target', 'artifact.bin'), 'utf8')).toBe('keep me\n')
  })

  it('restores AGENTS.md from the snapshot so live guidance discovery sees the rewound tree', async () => {
    const repo = gitRepo()
    writeFileSync(join(repo, 'AGENTS.md'), 'guidance from turn one\n', 'utf8')
    git(repo, 'add', '-A')
    git(repo, 'commit', '-qm', 'guidance v1')
    const turn1 = await snapshotWorkingTree(repo)
    expect(turn1.ok).toBe(true)
    writeFileSync(join(repo, 'AGENTS.md'), 'guidance from turn two\n', 'utf8')
    const turn2 = await snapshotWorkingTree(repo)
    expect(turn2.ok).toBe(true)

    // `/rewind` restores the working tree before entering the child session; system-prompt
    // discovery runs against that live restored tree (no separate Git-tree reader needed).
    const restored = await restoreGitTree(repo, turn1.tree as string, { currentTree: turn2.tree as string })
    expect(restored.ok).toBe(true)
    expect(readFileSync(join(repo, 'AGENTS.md'), 'utf8')).toBe('guidance from turn one\n')
    const { composeSystemPrompt } = await import('../plugins/flare/src/system-prompt.js') as {
      composeSystemPrompt: (base: string, repoRoot: string) => string
    }
    const prompt = composeSystemPrompt('base prompt', repo)
    expect(prompt).toContain('guidance from turn one')
    expect(prompt).not.toContain('guidance from turn two')
  })
})

describe('store helpers, pins and failure reasons', () => {
  it('respects XDG_STATE_HOME, formats pin refs and clears the undo state', async () => {
    const repo = gitRepo()
    const { env } = stateEnv()
    const dir = checkpointsDir(env)
    expect(dir.endsWith(join('dsh-tui', 'checkpoints'))).toBe(true)
    // A relative or empty XDG_STATE_HOME falls back to the home directory.
    expect(checkpointsDir({ HOME: env.HOME ?? '', XDG_STATE_HOME: '' }).startsWith(env.HOME ?? '')).toBe(true)
    expect(checkpointsDir({ HOME: env.HOME ?? '', XDG_STATE_HOME: 'rel' }).startsWith(env.HOME ?? '')).toBe(true)
    expect(checkpointPinRef('s/1', 'turn-2')).toBe(`${CHECKPOINT_PIN_REF_NAMESPACE}/s_1/turn-2`)

    const tree = (await gitTreeSnapshot(repo)) ?? ''
    saveCheckpoint({ sessionId: 's-clear', turn: 1, tree, createdAt: 1, repoRoot: repo }, env)
    saveRewindState('s-clear', 1, tree, env, () => 7)
    expect(loadCheckpoints('s-clear', env)[0]?.rewind?.tree).toBe(tree)
    expect(clearRewindState('s-clear', 1, env)).toEqual({ ok: true })
    expect(loadCheckpoints('s-clear', env)[0]?.rewind).toBeUndefined()
    expect(loadCheckpoints('s-clear', env)[0]?.tree).toBe(tree)
  })

  it('pins and unpins session checkpoint trees and reports availability', async () => {
    const repo = gitRepo()
    const tree = (await gitTreeSnapshot(repo)) ?? ''
    expect(pinCheckpointTree(repo, 's-pin', 'turn-1', tree)).toEqual({ ok: true })
    expect(git(repo, 'rev-parse', '--verify', '--quiet', checkpointPinRef('s-pin', 'turn-1'))).toBe(tree)
    expect(await ensureCheckpointTreeAvailable(repo, tree, [checkpointPinRef('s-pin', 'turn-1')])).toEqual({ ok: true, available: true })
    expect(unpinCheckpointTree(repo, 's-pin', 'turn-1')).toEqual({ ok: true })
    expect(() => git(repo, 'rev-parse', '--verify', '--quiet', checkpointPinRef('s-pin', 'turn-1'))).toThrow()
    pinCheckpointTree(repo, 's-pin', 'turn-2', tree)
    expect(unpinSessionCheckpointTrees(repo, 's-pin')).toEqual({ ok: true })
    expect(git(repo, 'for-each-ref', '--format=%(refname)', `${CHECKPOINT_PIN_REF_NAMESPACE}/s-pin/`)).toBe('')
  })

  it('pins into the requested repository even when GIT_DIR points at another one (v0.7.0 Pass 3 review)', async () => {
    const repo = gitRepo()
    const other = gitRepo()
    const tree = (await gitTreeSnapshot(repo)) ?? ''
    // A parent environment that would redirect an unscrubbed `git update-ref` into `other`.
    const hostileEnv = { ...process.env, GIT_DIR: join(other, '.git'), GIT_WORK_TREE: other }
    expect(pinCheckpointTree(repo, 's-env', 'turn-1', tree, hostileEnv)).toEqual({ ok: true })
    expect(git(repo, 'rev-parse', '--verify', '--quiet', checkpointPinRef('s-env', 'turn-1'))).toBe(tree)
    expect(git(other, 'for-each-ref', '--format=%(refname)', CHECKPOINT_PIN_REF_NAMESPACE)).toBe('')
    expect(unpinSessionCheckpointTrees(repo, 's-env', hostileEnv)).toEqual({ ok: true })
    expect(git(repo, 'for-each-ref', '--format=%(refname)', `${CHECKPOINT_PIN_REF_NAMESPACE}/s-env/`)).toBe('')
    expect(git(other, 'for-each-ref', '--format=%(refname)', CHECKPOINT_PIN_REF_NAMESPACE)).toBe('')
  })

  it('reports repo inspection and a one-line failure reason for a failed capture', async () => {
    const repo = gitRepo()
    const plain = tempDir('dsh-tui-checkpoint-plain-')
    expect(await isGitWorkTree(repo)).toBe(true)
    expect(await isGitWorkTree(plain)).toBe(false)
    expect(await inspectGitRepoRoot(repo)).toMatchObject({ kind: 'repo' })
    expect(await inspectGitRepoRoot(plain)).toEqual({ kind: 'not-repo' })
    expect(gitDetail('fatal: first line\nsecond line', 'fallback')).toBe('fatal: first line')
    expect(gitDetail('', 'fallback')).toBe('fallback')

    const { env } = stateEnv()
    resetCaptureFailures()
    recordCaptureFailure('s-fail', 3, 'git exploded', env)
    expect(captureFailureFor('s-fail', 3, env)).toMatchObject({ turn: 3, error: 'git exploded' })
    expect(checkpointMissReason('s-fail', 3, env)).toEqual({ reason: 'capture-failed', error: 'git exploded' })
    resetCaptureFailures()
  })
})

describe('non-git/multi-repo checkpoint hardening', () => {
  it('snapshots around an untracked unborn nested git repo and keeps it on rewind', async () => {
    const repo = gitRepo()
    const turn1 = await snapshotWorkingTree(repo)
    expect(turn1.ok).toBe(true)

    mkdirSync(join(repo, 'sub-empty'))
    git(join(repo, 'sub-empty'), 'init', '-q')
    writeFileSync(join(repo, 'sub-empty', 'nested.txt'), 'unborn work\n', 'utf8')
    writeFileSync(join(repo, 'a.txt'), 'two\n', 'utf8')
    const turn2 = await snapshotWorkingTree(repo)
    expect(turn2.ok).toBe(true)
    const paths = await gitTreePaths(repo, turn2.tree as string)
    expect(paths).toContain('a.txt')
    expect(paths).not.toContain('sub-empty')
    expect(paths?.some(path => path.startsWith('sub-empty/')) ?? false).toBe(false)

    const restored = await restoreGitTree(repo, turn1.tree as string, { currentTree: turn2.tree })
    expect(restored.ok).toBe(true)
    expect(readFileSync(join(repo, 'a.txt'), 'utf8')).toBe('one\n')
    expect(existsSync(join(repo, 'sub-empty', '.git'))).toBe(true)
    expect(readFileSync(join(repo, 'sub-empty', 'nested.txt'), 'utf8')).toBe('unborn work\n')
  })

  it('still refuses to replace an unborn nested git repo directory on restore', async () => {
    const repo = gitRepo()
    writeFileSync(join(repo, 'bundle'), 'plain file\n', 'utf8')
    git(repo, 'add', '-A')
    git(repo, 'commit', '-qm', 'add bundle file')
    const turn1 = await snapshotWorkingTree(repo)
    expect(turn1.ok).toBe(true)

    rmSync(join(repo, 'bundle'), { force: true })
    mkdirSync(join(repo, 'bundle'))
    git(join(repo, 'bundle'), 'init', '-q')
    writeFileSync(join(repo, 'bundle', 'work.txt'), 'unborn nested work\n', 'utf8')
    const turn2 = await snapshotWorkingTree(repo)
    expect(turn2.ok).toBe(true)

    const restored = await restoreGitTree(repo, turn1.tree as string, { currentTree: turn2.tree })
    expect(restored.ok).toBe(false)
    expect(restored.error).toMatch(/embedded git repository|nested Git repository/)
    expect(lstatSync(join(repo, 'bundle')).isDirectory()).toBe(true)
    expect(existsSync(join(repo, 'bundle', '.git'))).toBe(true)
    expect(readFileSync(join(repo, 'bundle', 'work.txt'), 'utf8')).toBe('unborn nested work\n')
  })

  it('does not let an accidental $HOME/.git hijack a strict descendant scratch dir', async () => {
    const home = realpathSync(tempDir('dsh-tui-checkpoint-home-'))
    const myRepo = join(home, 'my-repo')
    const scratchDir = join(home, 'scratch')
    git(home, 'init', '-q')
    git(home, 'config', 'user.email', 'test@example.invalid')
    git(home, 'config', 'user.name', 'Test')
    writeFileSync(join(home, 'home.txt'), 'home\n', 'utf8')
    git(home, 'add', '-A')
    git(home, 'commit', '-qm', 'home')
    mkdirSync(myRepo)
    git(myRepo, 'init', '-q')
    git(myRepo, 'config', 'user.email', 'test@example.invalid')
    git(myRepo, 'config', 'user.name', 'Test')
    writeFileSync(join(myRepo, 'repo.txt'), 'repo\n', 'utf8')
    git(myRepo, 'add', '-A')
    git(myRepo, 'commit', '-qm', 'repo')
    mkdirSync(scratchDir)

    const previousHome = process.env.HOME
    const previousCeiling = process.env.GIT_CEILING_DIRECTORIES
    delete process.env.GIT_CEILING_DIRECTORIES
    process.env.HOME = home
    try {
      expect(await inspectGitRepoRoot(scratchDir)).toEqual({ kind: 'not-repo' })
      expect(await inspectGitRepoRoot(myRepo)).toEqual({ kind: 'repo', root: myRepo })
      expect(await inspectGitRepoRoot(home)).toEqual({ kind: 'repo', root: home })
      expect(await snapshotWorkingTree(scratchDir)).toMatchObject({ ok: false, notGitWorkTree: true })
      expect(await isGitWorkTree(scratchDir)).toBe(false)
    } finally {
      if (previousHome === undefined) delete process.env.HOME
      else process.env.HOME = previousHome
      if (previousCeiling === undefined) delete process.env.GIT_CEILING_DIRECTORIES
      else process.env.GIT_CEILING_DIRECTORIES = previousCeiling
    }
  })
})
