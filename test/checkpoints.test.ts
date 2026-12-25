import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import {
  captureBaselineCheckpoint,
  captureFailureFor,
  captureTurnCheckpoint,
  CHECKPOINT_PIN_REF_NAMESPACE,
  CHECKPOINT_STORE_VERSION,
  checkpointMetaPath,
  checkpointMissReason,
  checkpointPinRef,
  checkpointsDir,
  checkpointsPath,
  cleanGitEnv,
  clearPendingRewind,
  clearRewindState,
  ensureCheckpointTreeAvailable,
  loadPendingRewind,
  pendingRewindPath,
  pinCheckpointTree,
  pinRecoveryTree,
  readCheckpointPinTree,
  releaseRecoveryPinsForTree,
  unpinCheckpointTree,
  unpinSessionCheckpointTrees,
  listRecoveryPins,
  savePendingRewind,
  type PendingRewindRecord,
  GIT_LISTING_MAX_BYTES,
  gitDetail,
  gitTreeEntriesResult,
  gitTreePaths,
  gitTreePathsResult,
  gitTreeSnapshot,
  inspectGitRepoRoot,
  isGitWorkTree,
  isLockStale,
  isProcessAlive,
  loadCheckpoints,
  readLockPid,
  readLockToken,
  saveCheckpointAsync,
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

  it('tightens a store file an older build left world-readable', async () => {
    process.umask(0o022)
    const repo = gitRepo()
    const { env } = stateEnv()
    expect((await captureTurnCheckpoint({ sessionId: 'session-tight', turn: 1, cwd: repo, env })).ok).toBe(true)
    const file = checkpointsPath('session-tight', env)
    chmodSync(file, 0o644)
    expect((await captureTurnCheckpoint({ sessionId: 'session-tight', turn: 2, cwd: repo, env })).ok).toBe(true)
    expect(statSync(file).mode & 0o777).toBe(0o600)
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

  it('tells a broken git apart from a plain directory (Wave C1)', async () => {
    // Only a directory that really holds no work tree may be skipped in silence: a git
    // that cannot answer (a `.git` file pointing nowhere, no git binary at all) is a
    // capture failure that must reach the sidecar and the notice, not vanish.
    const broken = tempDir('dsh-tui-checkpoint-broken-')
    writeFileSync(join(broken, '.git'), 'gitdir: /nonexistent/repository\n', 'utf8')
    const inspected = await inspectGitRepoRoot(broken)
    expect(inspected.kind).toBe('error')
    expect(inspected.kind === 'error' ? inspected.error : '').toContain('cannot neutralise git configuration')
    expect(inspected.kind === 'error' ? inspected.error : '').toContain('gitfile does not point to a valid repository')

    const snapshot = await snapshotWorkingTree(broken)
    expect(snapshot.ok).toBe(false)
    expect(snapshot.notGitWorkTree).toBeUndefined()
    expect(snapshot.aborted).toBeUndefined()
    expect(snapshot.error).toContain('cannot neutralise git configuration')

    const { env } = stateEnv()
    const failed = await captureTurnCheckpoint({ sessionId: 'session-broken', turn: 1, cwd: broken, env })
    expect(failed.ok).toBe(false)
    expect(failed.skipped).toBeUndefined()
    expect(failed.aborted).toBeUndefined()
    expect(failed.error).toContain('cannot neutralise git configuration')
    expect(failed.error).not.toContain('git rev-parse --show-toplevel')
    expect(captureFailureFor('session-broken', 1, env)?.error).toContain('cannot neutralise git configuration')
    expect(checkpointMissReason('session-broken', 1, env)).toMatchObject({ reason: 'capture-failed' })

    // The classifications the rest of the capture path relies on.
    const repo = gitRepo()
    expect(await inspectGitRepoRoot(repo)).toMatchObject({ kind: 'repo' })
    const plain = tempDir('dsh-tui-checkpoint-plain-probe-')
    expect(await inspectGitRepoRoot(plain)).toEqual({ kind: 'not-repo' })
    // A bare repository has no work tree to snapshot: still skipped, not an error.
    const bare = tempDir('dsh-tui-checkpoint-bare-')
    git(bare, 'init', '-q', '--bare')
    expect(await inspectGitRepoRoot(bare)).toEqual({ kind: 'not-repo' })
    // An already-aborted signal is a cancellation, not a verdict about the directory.
    const controller = new AbortController()
    controller.abort()
    expect(await inspectGitRepoRoot(repo, controller.signal)).toEqual({ kind: 'aborted' })
    expect((await snapshotWorkingTree(repo, { signal: controller.signal })).aborted).toBe(true)

    // A host without `git` on PATH has nothing to snapshot, so it is skipped like a plain
    // directory instead of warning on every turn — see the dedicated case below.
    const savedPath = process.env.PATH
    const emptyBin = tempDir('dsh-tui-checkpoint-nogit-')
    try {
      process.env.PATH = emptyBin
      const missing = await snapshotWorkingTree(repo)
      expect(missing.ok).toBe(false)
      expect(missing.notGitWorkTree).toBe(true)
    } finally {
      process.env.PATH = savedPath
    }
  })

  it('skips a host with no git binary in silence while a corrupt .git stays an error', async () => {
    // No `git` binary on PATH (`ENOENT`): nothing can be snapshotted and nothing the user
    // could do from inside the TUI would help, so it is treated as "no work tree here" —
    // no failure sidecar, no warn notice — and the conversation still rewinds.
    const repo = gitRepo()
    const { env } = stateEnv()
    const savedPath = process.env.PATH
    const emptyBin = tempDir('dsh-tui-checkpoint-nogit-skip-')
    try {
      process.env.PATH = emptyBin
      expect(await inspectGitRepoRoot(repo)).toEqual({ kind: 'not-repo' })

      const snapshot = await snapshotWorkingTree(repo)
      expect(snapshot.ok).toBe(false)
      expect(snapshot.notGitWorkTree).toBe(true)
      expect(snapshot.error).toContain('not a git work tree')

      const skipped = await captureTurnCheckpoint({ sessionId: 'session-nogit', turn: 1, cwd: repo, env })
      expect(skipped.ok).toBe(false)
      expect(skipped.skipped).toBe(true)
      expect(skipped.checkpoint).toBeUndefined()
      expect(existsSync(checkpointMetaPath('session-nogit', env))).toBe(false)
      expect(captureFailureFor('session-nogit', 1, env)).toBeUndefined()
      expect(checkpointMissReason('session-nogit', 1, env)).toEqual({ reason: 'not-recorded' })
    } finally {
      process.env.PATH = savedPath
    }

    // A corrupt `.git` is not a missing binary: git answered and said the repository is
    // broken, so it stays a real error that reaches the sidecar and the notice.
    const broken = tempDir('dsh-tui-checkpoint-broken-git-')
    writeFileSync(join(broken, '.git'), 'gitdir: /nonexistent/repository\n', 'utf8')
    const inspected = await inspectGitRepoRoot(broken)
    expect(inspected.kind).toBe('error')
    const failed = await captureTurnCheckpoint({ sessionId: 'session-corrupt-git', turn: 1, cwd: broken, env })
    expect(failed.ok).toBe(false)
    expect(failed.skipped).toBeUndefined()
    expect(failed.error).toContain('cannot neutralise git configuration')
    expect(failed.error).not.toContain('git rev-parse --show-toplevel')
    expect(captureFailureFor('session-corrupt-git', 1, env)?.error).toContain('cannot neutralise git configuration')
    expect(checkpointMissReason('session-corrupt-git', 1, env)).toMatchObject({ reason: 'capture-failed' })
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

  it('never rounds a turn or a recorded seq, so an invalid value stays visible (v0.4.5 M2)', async () => {
    const repo = gitRepo()
    const { env } = stateEnv()
    // A fractional or negative turn is not a turn: it used to be floored (1.5 -> 1,
    // -0.5 -> 0), filing the checkpoint under a turn the caller never asked for.
    for (const turn of [1.5, -0.5, 0, -1, 2 ** 53]) {
      const result = await captureTurnCheckpoint({ sessionId: 's-badturn', turn, cwd: repo, env })
      expect(result.ok, String(turn)).toBe(false)
      expect(result.error, String(turn)).toContain('turn must be a positive integer')
    }
    expect(loadCheckpoints('s-badturn', env)).toEqual([])
    // A baseline capture for the same invalid turns captures nothing either.
    for (const turn of [1.5, -0.5]) {
      expect((await captureBaselineCheckpoint({ sessionId: 's-badturn-base', turn, cwd: repo, env })).ok, String(turn)).toBe(false)
    }
    expect(loadCheckpoints('s-badturn-base', env)).toEqual([])

    // A fractional or negative `seq` is stored verbatim. Rounding it to 1 would look like a
    // valid event position, so `/rewind` would cut the fork at the wrong event instead of
    // refusing the checkpoint as unreplayable.
    const fractional = await captureTurnCheckpoint({ sessionId: 's-fracseq', turn: 1, seq: 1.5, cwd: repo, env })
    expect(fractional.ok).toBe(true)
    expect(fractional.checkpoint?.seq).toBe(1.5)
    expect(loadCheckpoints('s-fracseq', env)[0]?.seq).toBe(1.5)

    const negative = await captureTurnCheckpoint({ sessionId: 's-negseq', turn: 1, seq: -0.5, cwd: repo, env })
    expect(negative.ok).toBe(true)
    expect(loadCheckpoints('s-negseq', env)[0]?.seq).toBe(-0.5)

    // The store parse keeps an invalid seq as written and drops entries whose turn is not a
    // positive safe integer, instead of rounding either one back into a valid-looking value.
    const { env: handEnv } = stateEnv()
    const file = checkpointsPath('s-hand', handEnv)
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, `${JSON.stringify({
      version: 2,
      entries: [
        { sessionId: 's-hand', turn: 1.5, tree: 'a'.repeat(40), createdAt: 1 },
        { sessionId: 's-hand', turn: 0, tree: 'b'.repeat(40), createdAt: 1 },
        { sessionId: 's-hand', turn: 2, seq: 2.5, tree: 'c'.repeat(40), createdAt: 1 },
      ],
    }, null, 2)}\n`, 'utf8')
    const loaded = loadCheckpoints('s-hand', handEnv)
    expect(loaded.map(entry => entry.turn)).toEqual([2])
    expect(loaded[0]?.seq).toBe(2.5)

    // A pre-rewind state is keyed by the exact turn too: a fractional one is refused rather
    // than filed under the turn it would round to.
    expect(saveRewindState('s-hand', 1.5, 'a'.repeat(40), handEnv).ok).toBe(false)
    expect(saveRewindState('s-hand', -0.5, 'a'.repeat(40), handEnv).ok).toBe(false)
    expect(loadCheckpoints('s-hand', handEnv).map(entry => entry.turn)).toEqual([2])
  })

  it('treats a corrupt store as empty and recovers on the next save', async () => {
    const repo = gitRepo()
    const { env } = stateEnv()
    const file = checkpointsPath('s-corrupt', env)
    const dir = file.slice(0, file.lastIndexOf('/'))
    execFileSync('mkdir', ['-p', dir])
    writeFileSync(file, '{ not json', 'utf8')
    expect(loadCheckpoints('s-corrupt', env)).toEqual([])
    const saved = await captureTurnCheckpoint({ sessionId: 's-corrupt', turn: 1, cwd: repo, env })
    expect(saved.ok).toBe(true)
    expect(loadCheckpoints('s-corrupt', env)).toHaveLength(1)
  })

  it('reports an unwritable store instead of throwing', async () => {
    const repo = gitRepo()
    const home = tempDir('dsh-tui-checkpoint-ro-')
    const notADir = join(home, 'state-is-a-file')
    writeFileSync(notADir, 'not a directory', 'utf8')
    const env = { HOME: home, XDG_STATE_HOME: notADir } as NodeJS.ProcessEnv
    const result = await captureTurnCheckpoint({ sessionId: 's-ro', turn: 1, cwd: repo, env })
    expect(result.ok).toBe(false)
    expect(result.checkpoint).toBeUndefined()
    expect(typeof result.error).toBe('string')
    expect(loadCheckpoints('s-ro', env)).toEqual([])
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

  it('waits for another writer and reads what it wrote, so no entry is lost', async () => {
    const { env } = stateEnv()
    const file = checkpointsPath('s-race', env)
    mkdirSync(dirname(file), { recursive: true })
    const first = { sessionId: 's-race', turn: 1, tree: 'a'.repeat(40), createdAt: 1 }
    expect(saveCheckpoint(first, env).ok).toBe(true)

    const lock = `${file}.lock`
    writeFileSync(lock, 'other writer\n', 'utf8')
    const second = { sessionId: 's-race', turn: 2, tree: 'b'.repeat(40), createdAt: 2 }
    // Another process finishes its own write and releases the lock while we wait on it.
    const other = spawn('node', ['-e', [
      "const fs = require('node:fs')",
      'setTimeout(() => {',
      `  fs.writeFileSync(${JSON.stringify(file)}, JSON.stringify(${JSON.stringify([first, second])}, null, 2) + '\\n')`,
      `  fs.rmSync(${JSON.stringify(lock)}, { force: true })`,
      '}, 150)',
    ].join('\n')], { stdio: 'ignore' })

    const started = Date.now()
    const result = saveCheckpoint({ sessionId: 's-race', turn: 3, tree: 'c'.repeat(40), createdAt: 3 }, env)
    expect(result.ok).toBe(true)
    // It waited for the other writer instead of racing it.
    expect(Date.now() - started).toBeGreaterThanOrEqual(100)
    expect(loadCheckpoints('s-race', env).map(entry => entry.turn)).toEqual([1, 2, 3])
    expect(existsSync(lock)).toBe(false)
    other.kill()
  })

  it('breaks a stale lock, and refuses rather than hanging on a live one', () => {
    const { env } = stateEnv()
    const file = checkpointsPath('s-lock', env)
    mkdirSync(dirname(file), { recursive: true })
    const lock = `${file}.lock`
    writeFileSync(lock, 'dead writer\n', 'utf8')
    const old = new Date(Date.now() - 60_000)
    utimesSync(lock, old, old)
    expect(saveCheckpoint({ sessionId: 's-lock', turn: 1, tree: 'a'.repeat(40), createdAt: 1 }, env).ok).toBe(true)
    expect(loadCheckpoints('s-lock', env).map(entry => entry.turn)).toEqual([1])

    // A fresh lock blocks the write; it gives up instead of hanging, and what was
    // already stored is untouched.
    writeFileSync(lock, `${process.pid}\n`, 'utf8')
    const blocked = saveCheckpoint({ sessionId: 's-lock', turn: 2, tree: 'b'.repeat(40), createdAt: 2 }, env)
    expect(blocked.ok).toBe(false)
    expect(blocked.error).toContain('locked by another writer')
    expect(loadCheckpoints('s-lock', env).map(entry => entry.turn)).toEqual([1])
    // The failed write left no lock of its own and no temp file.
    expect(readdirSync(dirname(file)).sort()).toEqual(['s-lock.json', 's-lock.json.lock'])
  }, 15_000)
})

describe('baseline checkpoints and pruning', () => {
  it('answers whether a directory is a git work tree', async () => {
    const repo = gitRepo()
    const plain = tempDir('dsh-tui-checkpoint-isgit-plain-')
    expect(await isGitWorkTree(repo)).toBe(true)
    expect(await isGitWorkTree(plain)).toBe(false)
    expect(await isGitWorkTree('')).toBe(false)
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

  it('keeps the seq when a re-capture of the same turn has none', async () => {
    const repo = gitRepo()
    const { env } = stateEnv()
    await captureTurnCheckpoint({ sessionId: 's-reseq', turn: 2, seq: 9, cwd: repo, env, now: () => 1 })
    writeFileSync(join(repo, 'a.txt'), 'later\n', 'utf8')
    await captureTurnCheckpoint({ sessionId: 's-reseq', turn: 2, cwd: repo, env, now: () => 2 })
    const stored = loadCheckpoints('s-reseq', env)
    expect(stored).toHaveLength(1)
    expect(stored[0]).toMatchObject({ turn: 2, seq: 9 })
    expect(git(repo, 'show', `${stored[0]?.tree ?? ''}:a.txt`).trim()).toBe('later')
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

  it('treats a full store that starts above the turn as the cap too', () => {
    // A store written before the cap was recorded has no sidecar to say so.
    const { env } = stateEnv()
    for (let turn = 8; turn <= 7 + MAX_CHECKPOINTS_PER_SESSION; turn += 1) {
      expect(saveCheckpoint({ sessionId: 's-legacy', turn, tree: 'b'.repeat(40), createdAt: turn }, env).ok).toBe(true)
    }
    expect(existsSync(checkpointMetaPath('s-legacy', env))).toBe(false)
    expect(checkpointMissReason('s-legacy', 3, env)).toEqual({ reason: 'dropped-by-cap', kept: MAX_CHECKPOINTS_PER_SESSION })
    // Inside the window the turn is simply one this session never recorded.
    expect(checkpointMissReason('s-legacy', 12, env)).toEqual({ reason: 'not-recorded' })
  })

  it('records a failed capture inside a git work tree and names its error', async () => {
    // A real failure — the repository's index is unreadable, so the snapshot's
    // `git add -A` fails — as opposed to a plain directory, which is skipped silently.
    const repo = gitRepo()
    writeFileSync(join(repo, '.git', 'index'), 'not a git index', 'utf8')
    const { env } = stateEnv()
    const failed = await captureTurnCheckpoint({ sessionId: 's-fail', turn: 2, cwd: repo, env })
    expect(failed.ok).toBe(false)
    expect(failed.skipped).toBeUndefined()
    expect(failed.error).toMatch(/^git add -A: /)
    expect(checkpointMissReason('s-fail', 2, env)).toEqual({ reason: 'capture-failed', error: failed.error })
    expect(captureFailureFor('s-fail', 2, env)).toMatchObject({ turn: 2 })
    // Turn 1 was never attempted: that is the ordinary "not recorded" case.
    expect(checkpointMissReason('s-fail', 1, env)).toEqual({ reason: 'not-recorded' })
  })

  it('keeps the failure in the sidecar for a later process', async () => {
    const repo = gitRepo()
    writeFileSync(join(repo, '.git', 'index'), 'not a git index', 'utf8')
    const { env } = stateEnv()
    await captureTurnCheckpoint({ sessionId: 's-fail-persist', turn: 2, cwd: repo, env })
    const meta = JSON.parse(readFileSync(checkpointMetaPath('s-fail-persist', env), 'utf8')) as { failures: Array<{ turn: number }> }
    expect(meta.failures).toHaveLength(1)
    expect(meta.failures[0]).toMatchObject({ turn: 2 })
    // A fresh process has no in-memory record: the sidecar still names the reason.
    resetCaptureFailures()
    expect(checkpointMissReason('s-fail-persist', 2, env).reason).toBe('capture-failed')
  })

  it('clears a recorded failure once the turn is captured', async () => {
    const repo = gitRepo()
    const { env } = stateEnv()
    recordCaptureFailure('s-clear', 1, 'git add -A: boom', env, () => 5)
    expect(checkpointMissReason('s-clear', 1, env)).toEqual({ reason: 'capture-failed', error: 'git add -A: boom' })
    const captured = await captureTurnCheckpoint({ sessionId: 's-clear', turn: 1, cwd: repo, env })
    expect(captured.ok).toBe(true)
    expect(checkpointMissReason('s-clear', 1, env)).toEqual({ reason: 'not-recorded' })
    // Nothing left to say, so the sidecar is gone again.
    expect(existsSync(checkpointMetaPath('s-clear', env))).toBe(false)
    expect(captureFailureFor('s-clear', 1, env)).toBeUndefined()
    // A successful session leaves the checkpoint directory as store files only.
    expect(readdirSync(dirname(checkpointsPath('s-clear', env)))).toEqual(['s-clear.json'])
  })

  it('still names a failed capture when the state directory is unwritable', async () => {
    const repo = gitRepo()
    const home = tempDir('dsh-tui-checkpoint-fail-ro-')
    const notADir = join(home, 'state-is-a-file')
    writeFileSync(notADir, 'not a directory', 'utf8')
    const env = { HOME: home, XDG_STATE_HOME: notADir } as NodeJS.ProcessEnv
    const result = await captureTurnCheckpoint({ sessionId: 's-fail-ro', turn: 3, cwd: repo, env })
    expect(result.ok).toBe(false)
    // The sidecar could not be written either, so this process's own record is what
    // `/rewind` reads.
    expect(checkpointMissReason('s-fail-ro', 3, env).reason).toBe('capture-failed')
    resetCaptureFailures()
    expect(checkpointMissReason('s-fail-ro', 3, env)).toEqual({ reason: 'not-recorded' })
  })

  it('prunes a failure for a turn past the cut a rewind made', () => {
    const { env } = stateEnv()
    saveCheckpoint({ sessionId: 's-prune-fail', turn: 1, tree: 'a'.repeat(40), createdAt: 1 }, env)
    saveCheckpoint({ sessionId: 's-prune-fail', turn: 2, tree: 'b'.repeat(40), createdAt: 2 }, env)
    recordCaptureFailure('s-prune-fail', 3, 'snapshot failed', env, () => 3)
    expect(pruneCheckpoints('s-prune-fail', 2, env).ok).toBe(true)
    expect(captureFailureFor('s-prune-fail', 3, env)).toBeUndefined()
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

  it('never reads a `:`-leading filename as git pathspec magic (L2)', async () => {
    // `git check-ignore` reads a pathspec that starts with `:` as magic: `:!x/AGENTS.md` is
    // an *exclude* pathspec (fatal for this command) and `:/y` means "y from the repository
    // root". Either way a real file of that name got an error or a wrong "not ignored"
    // verdict, so the restore deleted a file the target turn had ignored. Prefixing `./`
    // makes each path an ordinary pathspec again.
    for (const rel of [':!x/AGENTS.md', ':/y']) {
      const repo = gitRepo()
      const [colonDir] = rel.split('/')
      mkdirSync(join(repo, colonDir as string), { recursive: true })
      writeFileSync(join(repo, '.gitignore'), `${rel}\n`, 'utf8')
      git(repo, 'add', '.gitignore')
      git(repo, 'commit', '-qm', `ignore ${rel}`)
      // Turn 1: the colon-named file is ignored, so the snapshot has no entry for it.
      writeFileSync(join(repo, 'a.txt'), 'after turn 1\n', 'utf8')
      writeFileSync(join(repo, rel), 'TOP SECRET\n', 'utf8')
      const turn1 = await gitTreeSnapshot(repo)
      expect(await gitTreePaths(repo, turn1 as string), rel).not.toContain(rel)

      // Turn 2: the agent stops ignoring it and creates a plain file too.
      writeFileSync(join(repo, '.gitignore'), 'other/\n', 'utf8')
      writeFileSync(join(repo, 'plain.txt'), 'created in turn 2\n', 'utf8')
      const turn2 = await gitTreeSnapshot(repo)
      expect(await gitTreePaths(repo, turn2 as string), rel).toContain(rel)

      const restored = await restoreGitTree(repo, turn1 as string, { currentTree: turn2 as string })
      // `check-ignore` answered (no pathspec-magic failure on the way).
      expect(restored.ok, rel).toBe(true)
      expect(restored.error, rel).toBeUndefined()
      // Ignored at the target turn, so it survives the restore; the never-ignored file goes.
      expect(readFileSync(join(repo, rel), 'utf8'), rel).toBe('TOP SECRET\n')
      expect(existsSync(join(repo, 'plain.txt')), rel).toBe(false)
      expect(restored.removed, rel).toBe(1)
    }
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

describe('repo-local exclude patterns travel with a checkpoint (audit S10)', () => {
  it('keeps a file .git/info/exclude ignored at the target turn after it is un-excluded', async () => {
    const repo = gitRepo()
    const excludeFile = join(repo, '.git', 'info', 'exclude')
    writeFileSync(excludeFile, '# local secrets\nsecret.local\n', 'utf8')

    // Turn 1: secret.local is ignored through .git/info/exclude — which lives in no tree —
    // so the snapshot has no entry for it. The capture remembers the patterns that ignored it.
    writeFileSync(join(repo, 'a.txt'), 'after turn 1\n', 'utf8')
    writeFileSync(join(repo, 'secret.local'), 'TOP SECRET\n', 'utf8')
    const turn1 = await snapshotWorkingTree(repo)
    expect(turn1.ok).toBe(true)
    expect(turn1.infoExclude).toBe('secret.local')
    expect(await gitTreePaths(repo, turn1.tree as string)).not.toContain('secret.local')

    // Turn 2: the pattern is gone, so secret.local is an ordinary file and lands in the
    // snapshot, beside a plain file the later turn created.
    writeFileSync(excludeFile, '# nothing ignored\n', 'utf8')
    writeFileSync(join(repo, 'plain.txt'), 'created in turn 2\n', 'utf8')
    const turn2 = await snapshotWorkingTree(repo)
    expect(turn2.ok).toBe(true)
    expect(turn2.infoExclude).toBeUndefined()
    expect(await gitTreePaths(repo, turn2.tree as string)).toContain('secret.local')

    // Restoring turn 1: secret.local is in the pre-restore snapshot but not in the target
    // tree, and the on-disk rules no longer ignore it — the checkpoint's own patterns keep
    // it, while the plain file is still removed.
    const restored = await restoreGitTree(repo, turn1.tree as string, {
      currentTree: turn2.tree as string,
      targetInfoExclude: turn1.infoExclude,
    })
    expect(restored.ok).toBe(true)
    expect(restored.removed).toBe(1)
    expect(readFileSync(join(repo, 'secret.local'), 'utf8')).toBe('TOP SECRET\n')
    expect(existsSync(join(repo, 'plain.txt'))).toBe(false)

    // Without those patterns the same restore deletes it: that is the failure the
    // checkpoint's copy exists to prevent.
    const naive = await restoreGitTree(repo, turn1.tree as string, { currentTree: turn2.tree as string })
    expect(naive.ok).toBe(true)
    expect(existsSync(join(repo, 'secret.local'))).toBe(false)
  })

  it('stores the patterns on the checkpoint and its pre-rewind state', () => {
    const { env } = stateEnv()
    const tree = 'a'.repeat(40)
    expect(saveCheckpoint({ sessionId: 's-info', turn: 1, tree, createdAt: 1, infoExclude: 'secret.local' }, env).ok).toBe(true)
    // A re-capture that reports no patterns keeps the ones the turn was captured with.
    expect(saveCheckpoint({ sessionId: 's-info', turn: 1, tree, createdAt: 2 }, env).ok).toBe(true)
    expect(loadCheckpoints('s-info', env)[0]?.infoExclude).toBe('secret.local')
    // The pre-rewind state records the patterns that were in force when it was snapshotted.
    expect(saveRewindState('s-info', 1, 'b'.repeat(40), env, () => 3, undefined, 'other.local').ok).toBe(true)
    const entry = loadCheckpoints('s-info', env)[0]
    expect(entry?.infoExclude).toBe('secret.local')
    expect(entry?.rewind?.infoExclude).toBe('other.local')
  })
})

describe('repository-configured commands (audit S11)', () => {
  /** A script that drops a marker file, then passes stdin through (a filter). */
  function markerScript(path: string, marker: string, passthrough: boolean): void {
    const body = `#!/bin/sh\ntouch "${marker}"\n${passthrough ? 'cat\n' : ''}`
    writeFileSync(path, body, { encoding: 'utf8', mode: 0o755 })
    chmodSync(path, 0o755)
  }

  it('never runs the repository fsmonitor hook or configured filters', async () => {
    const repo = gitRepo()
    const markers = tempDir('dsh-tui-checkpoint-markers-')
    const fsmonitor = join(repo, 'fsmonitor.sh')
    const clean = join(repo, 'clean.sh')
    const smudge = join(repo, 'smudge.sh')
    markerScript(fsmonitor, join(markers, 'fsmonitor'), false)
    markerScript(clean, join(markers, 'clean'), true)
    markerScript(smudge, join(markers, 'smudge'), true)

    // A file that a configured filter would run on, committed before the filter exists.
    writeFileSync(join(repo, '.gitattributes'), 'filtered.txt filter=marker\n', 'utf8')
    writeFileSync(join(repo, 'filtered.txt'), 'one\n', 'utf8')
    git(repo, 'add', '-A')
    git(repo, 'commit', '-qm', 'attributes')

    // The "agent" writes the repository config and attributes the snapshot honours.
    git(repo, 'config', 'core.fsmonitor', fsmonitor)
    git(repo, 'config', 'filter.marker.clean', clean)
    git(repo, 'config', 'filter.marker.smudge', smudge)
    writeFileSync(join(repo, 'filtered.txt'), 'two\n', 'utf8')
    git(repo, 'add', '-A')
    git(repo, 'commit', '-qm', 'filtered')
    const seen = (): string[] => readdirSync(markers).sort()
    for (const name of seen()) rmSync(join(markers, name), { force: true })
    expect(seen()).toEqual([])

    // Capture: `git add -A` would run the fsmonitor hook and the clean filter.
    writeFileSync(join(repo, 'filtered.txt'), 'turn 1\n', 'utf8')
    const turn1 = await snapshotWorkingTree(repo)
    expect(turn1.ok).toBe(true)
    expect(seen()).toEqual([])

    // A later turn, then a restore: `checkout-index` would run the smudge filter.
    writeFileSync(join(repo, 'turn2.txt'), 'created later\n', 'utf8')
    const turn2 = await snapshotWorkingTree(repo)
    expect(turn2.ok).toBe(true)
    expect(seen()).toEqual([])
    const restored = await restoreGitTree(repo, turn1.tree as string, { currentTree: turn2.tree as string })
    expect(restored.ok).toBe(true)
    expect(seen()).toEqual([])
    // The restore itself still did its job.
    expect(readFileSync(join(repo, 'filtered.txt'), 'utf8')).toBe('turn 1\n')
    expect(existsSync(join(repo, 'turn2.txt'))).toBe(false)
  })

  it('neutralises a filter driver whose name contains "=" (git splits -c at the first =)', async () => {
    // `-c filter.a=b.clean=` is read by git as the key `filter.a` with the value
    // `b.clean=`, so the override never applies and a driver named `a=b` runs. The
    // neutralising config therefore goes through GIT_CONFIG_KEY_<n>/VALUE_<n>.
    const repo = gitRepo()
    const markers = tempDir('dsh-tui-checkpoint-eq-markers-')
    const clean = join(repo, 'clean.sh')
    const smudge = join(repo, 'smudge.sh')
    markerScript(clean, join(markers, 'clean'), true)
    markerScript(smudge, join(markers, 'smudge'), true)

    writeFileSync(join(repo, '.gitattributes'), 'eq.txt filter=a=b\n', 'utf8')
    writeFileSync(join(repo, 'eq.txt'), 'one\n', 'utf8')
    git(repo, 'add', '-A')
    git(repo, 'commit', '-qm', 'attributes')
    // The "agent" configures the driver and the attributes that select it.
    git(repo, 'config', 'filter.a=b.clean', clean)
    git(repo, 'config', 'filter.a=b.smudge', smudge)
    const seen = (): string[] => readdirSync(markers).sort()
    for (const name of seen()) rmSync(join(markers, name), { force: true })

    // Capture: `git add -A` would run the clean filter.
    writeFileSync(join(repo, 'eq.txt'), 'turn 1\n', 'utf8')
    const turn1 = await snapshotWorkingTree(repo)
    expect(turn1.ok).toBe(true)
    expect(seen()).toEqual([])

    // Restore: `checkout-index` would run the smudge filter.
    writeFileSync(join(repo, 'turn2.txt'), 'created later\n', 'utf8')
    const turn2 = await snapshotWorkingTree(repo)
    expect(turn2.ok).toBe(true)
    expect(seen()).toEqual([])
    const restored = await restoreGitTree(repo, turn1.tree as string, { currentTree: turn2.tree as string })
    expect(restored.ok).toBe(true)
    expect(seen()).toEqual([])
    expect(readFileSync(join(repo, 'eq.txt'), 'utf8')).toBe('turn 1\n')
    expect(existsSync(join(repo, 'turn2.txt'))).toBe(false)
  })

  it('neutralises a filter driver whose dotted name looks like two subsections (filter "a.b")', async () => {
    // `[filter "a.b"] clean = …` is listed as `filter.a.b.clean`: a `[^.]+` driver name in
    // the neutraliser's listing pattern would skip this driver entirely and let it run.
    const repo = gitRepo()
    const markers = tempDir('dsh-tui-checkpoint-dotted-markers-')
    const clean = join(repo, 'clean.sh')
    const smudge = join(repo, 'smudge.sh')
    markerScript(clean, join(markers, 'clean'), true)
    markerScript(smudge, join(markers, 'smudge'), true)

    writeFileSync(join(repo, '.gitattributes'), 'ab.txt filter=a.b\n', 'utf8')
    writeFileSync(join(repo, 'ab.txt'), 'one\n', 'utf8')
    git(repo, 'add', '-A')
    git(repo, 'commit', '-qm', 'attributes')
    git(repo, 'config', 'filter.a.b.clean', clean)
    git(repo, 'config', 'filter.a.b.smudge', smudge)
    const seen = (): string[] => readdirSync(markers).sort()
    for (const name of seen()) rmSync(join(markers, name), { force: true })

    // Capture: `git add -A` would run the clean filter.
    writeFileSync(join(repo, 'ab.txt'), 'turn 1\n', 'utf8')
    const turn1 = await snapshotWorkingTree(repo)
    expect(turn1.ok).toBe(true)
    expect(seen()).toEqual([])

    // Restore: `checkout-index` would run the smudge filter.
    writeFileSync(join(repo, 'turn2.txt'), 'created later\n', 'utf8')
    const turn2 = await snapshotWorkingTree(repo)
    expect(turn2.ok).toBe(true)
    expect(seen()).toEqual([])
    const restored = await restoreGitTree(repo, turn1.tree as string, { currentTree: turn2.tree as string })
    expect(restored.ok).toBe(true)
    expect(seen()).toEqual([])
    expect(readFileSync(join(repo, 'ab.txt'), 'utf8')).toBe('turn 1\n')
    expect(existsSync(join(repo, 'turn2.txt'))).toBe(false)
  })

  it('neutralises an empty filter subsection (filter "") on capture and restore', async () => {
    // `[filter ""] clean = …` is valid git config and lists as `filter..clean`;
    // `.gitattributes` selects it with an empty attribute value (`filter=`). A `.+` driver
    // name in the neutraliser would skip it and let the clean/smudge scripts run.
    const repo = gitRepo()
    const { env } = stateEnv()
    const markers = tempDir('dsh-tui-checkpoint-empty-markers-')
    const clean = join(repo, 'clean.sh')
    const smudge = join(repo, 'smudge.sh')
    markerScript(clean, join(markers, 'clean'), true)
    markerScript(smudge, join(markers, 'smudge'), true)

    writeFileSync(join(repo, '.gitattributes'), 'empty.txt filter=\n', 'utf8')
    writeFileSync(join(repo, 'empty.txt'), 'one\n', 'utf8')
    git(repo, 'add', '-A')
    git(repo, 'commit', '-qm', 'attributes')
    git(repo, 'config', 'filter..clean', clean)
    git(repo, 'config', 'filter..smudge', smudge)
    const seen = (): string[] => readdirSync(markers).sort()
    for (const name of seen()) rmSync(join(markers, name), { force: true })

    // Capture: `git add -A` would run the clean filter.
    writeFileSync(join(repo, 'empty.txt'), 'turn 1\n', 'utf8')
    const turn1 = await captureTurnCheckpoint({ sessionId: 's-empty', turn: 1, cwd: repo, env })
    expect(turn1.ok).toBe(true)
    expect(seen()).toEqual([])

    // Restore: `checkout-index` would run the smudge filter.
    writeFileSync(join(repo, 'turn2.txt'), 'created later\n', 'utf8')
    const turn2 = await captureTurnCheckpoint({ sessionId: 's-empty', turn: 2, cwd: repo, env })
    expect(turn2.ok).toBe(true)
    expect(seen()).toEqual([])
    const restored = await restoreGitTree(repo, turn1.checkpoint?.tree as string, { currentTree: turn2.checkpoint?.tree })
    expect(restored.ok).toBe(true)
    expect(seen()).toEqual([])
    expect(readFileSync(join(repo, 'empty.txt'), 'utf8')).toBe('turn 1\n')
    expect(existsSync(join(repo, 'turn2.txt'))).toBe(false)
  })

  it('neutralises filter subsections containing U+2028, U+2029 or CR on capture and restore', async () => {
    // U+2028, U+2029 and CR are line terminators to JavaScript's `.`: without the dotAll
    // flag, and with a line-split listing that trims keys, these drivers were dropped.
    const repo = gitRepo()
    const { env } = stateEnv()
    const markers = tempDir('dsh-tui-checkpoint-linesep-markers-')
    const ls = join(repo, 'ls.sh')
    const ps = join(repo, 'ps.sh')
    markerScript(ls, join(markers, 'ls'), true)
    markerScript(ps, join(markers, 'ps'), true)

    writeFileSync(join(repo, '.gitattributes'), 'ls.txt filter=a\u2028b\nps.txt filter=a\u2029b\n', 'utf8')
    writeFileSync(join(repo, 'ls.txt'), 'one\n', 'utf8')
    writeFileSync(join(repo, 'ps.txt'), 'one\n', 'utf8')
    git(repo, 'add', '-A')
    git(repo, 'commit', '-qm', 'attributes')
    // Written raw: `git config`'s dotted-key CLI form cannot carry these subsection names
    // (and a CR would be trimmed by a line-oriented config writer).
    const configFile = join(repo, '.git', 'config')
    writeFileSync(
      configFile,
      `${readFileSync(configFile, 'utf8')}`
        + `[filter "a\u2028b"]\n\tclean = ${ls}\n\trequired = true\n`
        + `[filter "a\u2029b"]\n\tclean = ${ps}\n\trequired = true\n`
        + `[filter "a\rb"]\n\tclean = ${ls}\n`,
      'utf8',
    )
    const seen = (): string[] => readdirSync(markers).sort()
    for (const name of seen()) rmSync(join(markers, name), { force: true })

    writeFileSync(join(repo, 'ls.txt'), 'turn 1\n', 'utf8')
    writeFileSync(join(repo, 'ps.txt'), 'turn 1\n', 'utf8')
    const turn1 = await captureTurnCheckpoint({ sessionId: 's-linesep', turn: 1, cwd: repo, env })
    expect(turn1.ok).toBe(true)
    expect(seen()).toEqual([])

    writeFileSync(join(repo, 'turn2.txt'), 'created later\n', 'utf8')
    const turn2 = await captureTurnCheckpoint({ sessionId: 's-linesep', turn: 2, cwd: repo, env })
    expect(turn2.ok).toBe(true)
    expect(seen()).toEqual([])
    const restored = await restoreGitTree(repo, turn1.checkpoint?.tree as string, { currentTree: turn2.checkpoint?.tree })
    expect(restored.ok).toBe(true)
    expect(seen()).toEqual([])
    expect(readFileSync(join(repo, 'ls.txt'), 'utf8')).toBe('turn 1\n')
    expect(readFileSync(join(repo, 'ps.txt'), 'utf8')).toBe('turn 1\n')
    expect(existsSync(join(repo, 'turn2.txt'))).toBe(false)
  })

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

  it('fails closed on a non-UTF-8 driver name during capture and restore', async () => {
    const repo = gitRepo()
    const { env } = stateEnv()
    const markers = tempDir('dsh-tui-checkpoint-rawkey-markers-')
    const clean = join(repo, 'clean.sh')
    const smudge = join(repo, 'smudge.sh')
    markerScript(clean, join(markers, 'clean'), true)
    markerScript(smudge, join(markers, 'smudge'), true)
    // A baseline tree captured before the hostile configuration exists, so the restore has
    // a real target tree to refuse.
    writeFileSync(join(repo, 'a.txt'), 'turn 1\n', 'utf8')
    const baseline = await captureTurnCheckpoint({ sessionId: 's-raw-base', turn: 1, cwd: repo, env })
    expect(baseline.ok).toBe(true)
    const tree = baseline.checkpoint?.tree as string

    // `[filter "a\xffb"] clean = …` — a subsection name with a byte that is not valid UTF-8,
    // selected for every `*.txt`. Written as raw bytes so it stays exactly those bytes
    // (a JS string would have re-encoded it as U+FFFD and named another driver).
    const configFile = join(repo, '.git', 'config')
    writeFileSync(configFile, Buffer.concat([
      readFileSync(configFile),
      Buffer.from('[filter "a'),
      Buffer.from([0xff]),
      Buffer.from(`b"]\n\tclean = ${clean}\n\tsmudge = ${smudge}\n`),
    ]))
    writeFileSync(
      join(repo, '.gitattributes'),
      Buffer.concat([Buffer.from('*.txt filter=a'), Buffer.from([0xff]), Buffer.from('b\n')]),
    )
    const seen = (): string[] => readdirSync(markers).sort()
    for (const name of seen()) rmSync(join(markers, name), { force: true })

    // Capture: fails closed before git can run the clean filter, and the error names the
    // neutraliser failure itself — not a `git rev-parse --show-toplevel:` step that never ran.
    writeFileSync(join(repo, 'a.txt'), 'turn 2\n', 'utf8')
    const failed = await captureTurnCheckpoint({ sessionId: 's-raw', turn: 2, cwd: repo, env })
    expect(failed.ok).toBe(false)
    expect(failed.skipped).toBeUndefined()
    expect(failed.error).toMatch(/cannot neutralise git configuration: .*not valid UTF-8/)
    expect(failed.error).not.toContain('git rev-parse --show-toplevel')
    expect(seen()).toEqual([])

    // Restore: the same refusal, with nothing checked out.
    const restored = await restoreGitTree(repo, tree)
    expect(restored.ok).toBe(false)
    if (!restored.ok) expect(restored.error).toMatch(/cannot neutralise git configuration: .*not valid UTF-8/)
    expect(seen()).toEqual([])
    expect(readFileSync(join(repo, 'a.txt'), 'utf8')).toBe('turn 2\n')
  })

  it('sets GIT_NO_LAZY_FETCH so a partial clone cannot fetch during a restore', async () => {
    const repo = gitRepo()
    const blob = git(repo, 'rev-parse', 'HEAD:a.txt')
    const tree = git(repo, 'write-tree')
    // The blob is gone from the object store: restoring the tree has to reach for
    // it, and a partial clone would fetch it from its promisor remote — running
    // that remote's `uploadpack` command from a background operation.
    rmSync(join(repo, '.git', 'objects', blob.slice(0, 2), blob.slice(2)), { force: true })
    const marker = join(repo, 'promisor.marker')
    const uploadpack = join(repo, 'upload-pack.sh')
    writeFileSync(uploadpack, `#!/bin/sh\ntouch "${marker}"\nexit 1\n`, { encoding: 'utf8', mode: 0o755 })
    chmodSync(uploadpack, 0o755)
    git(repo, 'config', 'extensions.partialClone', 'origin')
    git(repo, 'config', 'remote.origin.url', `file://${repo}`)
    git(repo, 'config', 'remote.origin.promisor', 'true')
    git(repo, 'config', 'remote.origin.uploadpack', uploadpack)
    rmSync(join(repo, 'a.txt'), { force: true })

    await restoreGitTree(repo, tree)
    expect(existsSync(marker)).toBe(false)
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

describe('tree path listings (audit S13)', () => {
  it('lists a large repository in one call instead of truncating', async () => {
    const repo = gitRepo()
    // 1 500 paths in 50 directories: a listing that dropped entries would show up as
    // a wrong count, and a cap too small for a real repository would fail outright.
    const dirs = 50
    const perDir = 30
    for (let dir = 0; dir < dirs; dir += 1) {
      const path = join(repo, `d${String(dir).padStart(2, '0')}`)
      mkdirSync(path, { recursive: true })
      for (let file = 0; file < perDir; file += 1) {
        writeFileSync(join(path, `f${String(file).padStart(3, '0')}.txt`), 'x\n', 'utf8')
      }
    }
    git(repo, 'add', '-A')
    git(repo, 'commit', '-qm', 'many')
    const snap = await snapshotWorkingTree(repo)
    expect(snap.ok).toBe(true)

    const listing = await gitTreePathsResult(repo, snap.tree as string)
    expect(listing.ok).toBe(true)
    if (!listing.ok) return
    expect(listing.paths).toHaveLength(dirs * perDir + 1)
    expect(listing.paths).toContain('a.txt')
    expect(listing.paths).toContain('d00/f000.txt')
    expect(listing.paths).toContain('d49/f029.txt')
    // A path listing gets a far larger cap than an ordinary git call.
    expect(GIT_LISTING_MAX_BYTES).toBeGreaterThan(16 * 1024 * 1024)
  })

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

  it('refuses the restore when the pre-rewind tree cannot be listed (audit S17)', async () => {
    const repo = gitRepo()
    // Turn 1 holds only a.txt; turn 2 adds a dozen files, so its own path listing
    // outgrows a small cap while the target's still fits.
    const turn1 = await snapshotWorkingTree(repo)
    expect(turn1.ok).toBe(true)
    for (let index = 0; index < 12; index += 1) {
      writeFileSync(join(repo, `created-${String(index).padStart(2, '0')}.txt`), 'later\n', 'utf8')
    }
    writeFileSync(join(repo, 'a.txt'), 'two\n', 'utf8')
    const turn2 = await snapshotWorkingTree(repo)
    expect(turn2.ok).toBe(true)

    const cap = 40
    expect((await gitTreePathsResult(repo, turn1.tree as string, { maxBuffer: cap })).ok).toBe(true)
    expect((await gitTreePathsResult(repo, turn2.tree as string, { maxBuffer: cap })).ok).toBe(false)

    // The pre-rewind listing is what decides which files a later turn created. It used
    // to overflow, skip the removals and still report ok — the files stayed behind
    // while the UI said the rewind worked.
    const restored = await restoreGitTree(repo, turn1.tree as string, {
      currentTree: turn2.tree as string,
      listingMaxBytes: cap,
    })
    expect(restored.ok).toBe(false)
    expect(restored.error).toMatch(/pre-rewind tree could not be listed/)
    expect(restored.error).toMatch(/exceeded 40 bytes/)
    // Nothing was checked out and nothing was removed: the restore refused before it
    // touched the working tree.
    expect(readFileSync(join(repo, 'a.txt'), 'utf8')).toBe('two\n')
    expect(existsSync(join(repo, 'created-00.txt'))).toBe(true)
    expect(existsSync(join(repo, 'created-11.txt'))).toBe(true)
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

  it('cancels a baseline capture with the same signal', async () => {
    const repo = gitRepo()
    const { env } = stateEnv()
    const controller = new AbortController()
    controller.abort()
    const baseline = await captureBaselineCheckpoint({
      sessionId: 's-baseline-abort', turn: 3, cwd: repo, env, signal: controller.signal,
    })
    expect(baseline).toEqual({ ok: false, aborted: true, error: 'the capture was aborted before it finished' })
    expect(loadCheckpoints('s-baseline-abort', env)).toEqual([])
  })
})

describe('the ignore check during a restore (audit S17, B19)', () => {
  it('keeps a file the target tree ignored even when it was force-added afterwards', async () => {
    const repo = gitRepo()
    writeFileSync(join(repo, '.gitignore'), 'build.log\n', 'utf8')
    git(repo, 'add', '.gitignore')
    git(repo, 'commit', '-qm', 'ignore build.log')

    // Turn 1: build.log exists as ignored output, so the snapshot has no entry for it.
    writeFileSync(join(repo, 'a.txt'), 'after turn 1\n', 'utf8')
    writeFileSync(join(repo, 'build.log'), 'ignored output\n', 'utf8')
    const turn1 = await snapshotWorkingTree(repo)
    expect(turn1.ok).toBe(true)
    expect(await gitTreePaths(repo, turn1.tree as string)).not.toContain('build.log')

    // Turn 2: the agent force-adds it — it is tracked now — and creates a plain file.
    git(repo, 'add', '-f', 'build.log')
    writeFileSync(join(repo, 'plain.txt'), 'created in turn 2\n', 'utf8')
    const turn2 = await snapshotWorkingTree(repo)
    expect(turn2.ok).toBe(true)
    expect(await gitTreePaths(repo, turn2.tree as string)).toContain('build.log')

    const restored = await restoreGitTree(repo, turn1.tree as string, { currentTree: turn2.tree as string })
    expect(restored.ok).toBe(true)
    // The target turn's ignore rules decide — not the live index, where the path is
    // tracked now: `git check-ignore` without `--no-index` answered "not ignored" and
    // the restore deleted the file (audit B19).
    expect(readFileSync(join(repo, 'build.log'), 'utf8')).toBe('ignored output\n')
    // A file that was never ignored is still removed.
    expect(existsSync(join(repo, 'plain.txt'))).toBe(false)
    expect(restored.removed).toBe(1)
  })

  it('refuses the restore when git check-ignore cannot answer (audit S17)', async () => {
    const repo = gitRepo()
    // Turn 1: a file and a directory, both gone from the working tree by now, so the
    // hazard check has no candidate on disk to ask about and the removal pass is what
    // reaches git.
    mkdirSync(join(repo, 'd'))
    writeFileSync(join(repo, 'd', 'keep.txt'), 'restored by the rewind\n', 'utf8')
    const turn1 = await snapshotWorkingTree(repo)
    expect(turn1.ok).toBe(true)
    // Turn 2: the later turn's own file, which the restore would remove.
    rmSync(join(repo, 'a.txt'))
    rmSync(join(repo, 'd'), { recursive: true, force: true })
    writeFileSync(join(repo, 'later.txt'), 'made in turn 2\n', 'utf8')
    const turn2 = await snapshotWorkingTree(repo)
    expect(turn2.ok).toBe(true)

    // `core.excludesFile` points at `d`, which is a *directory* once the checkout has
    // restored the tree, and `git check-ignore` fails outright on it ("cannot use … as an
    // exclude file"): git cannot say what the target tree ignores. The restore deletes
    // nothing — it cannot know what to keep — and has to say so instead of reporting
    // success (audit S17).
    git(repo, 'config', 'core.excludesFile', join(repo, 'd'))
    const restored = await restoreGitTree(repo, turn1.tree as string, { currentTree: turn2.tree as string })
    expect(restored.ok).toBe(false)
    expect(restored.error).toMatch(/could not ask git which paths the target tree ignores/)
    expect(restored.removed).toBe(0)
    // The checkout itself did happen before the ignore check, so this is a partial
    // restore: the caller must keep what the attempt displaced reachable (re-audit H01).
    expect(restored.restored).toBe(2)
    expect(restored.wroteFiles).toBe(true)
    expect(readFileSync(join(repo, 'd', 'keep.txt'), 'utf8')).toBe('restored by the rewind\n')
    expect(existsSync(join(repo, 'later.txt'))).toBe(true)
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
  it('keeps a file standing in for a target directory: an ignored obstruction refuses the restore (S01)', async () => {
    const repo = gitRepo()
    // Turn 1: `obj/` is a directory holding a tracked file.
    mkdirSync(join(repo, 'obj'))
    writeFileSync(join(repo, 'obj', 'a'), 'compiled output\n', 'utf8')
    git(repo, 'add', '-A')
    git(repo, 'commit', '-qm', 'obj/a is tracked')
    const turn1 = await snapshotWorkingTree(repo)
    expect(turn1.ok).toBe(true)
    expect(await gitTreePaths(repo, turn1.tree as string)).toContain('obj/a')

    // Turn 2: `obj/` is replaced by a regular file of the same name holding unique bytes,
    // and it is ignored — so the recovery snapshot knows nothing about those bytes.
    rmSync(join(repo, 'obj'), { recursive: true, force: true })
    writeFileSync(join(repo, 'obj'), 'UNIQUE BLOB BYTES\n', 'utf8')
    writeFileSync(join(repo, '.gitignore'), 'obj\n', 'utf8')
    const turn2 = await snapshotWorkingTree(repo)
    expect(turn2.ok).toBe(true)
    expect(await gitTreePaths(repo, turn2.tree as string)).not.toContain('obj')
    expect(await gitTreePaths(repo, turn2.tree as string)).toContain('a.txt')

    // The leaf `obj/a` is absent (`ENOTDIR`), so a leaf-only look sees nothing to lose and
    // the forced checkout would delete `obj` to make the directory.
    const restored = await restoreGitTree(repo, turn1.tree as string, { currentTree: turn2.tree as string })
    expect(restored.ok).toBe(false)
    expect(restored.error).toMatch(/needs obj to be a directory/)
    expect(restored.error).toContain('move obj aside')
    expect(restored.restored).toBe(0)
    expect(restored.removed).toBe(0)
    // The file keeps its exact bytes; nothing was checked out or removed.
    expect(lstatSync(join(repo, 'obj')).isFile()).toBe(true)
    expect(readFileSync(join(repo, 'obj'), 'utf8')).toBe('UNIQUE BLOB BYTES\n')
    expect(existsSync(join(repo, 'obj', 'a'))).toBe(false)
    expect(readFileSync(join(repo, '.gitignore'), 'utf8')).toBe('obj\n')
  })

  it('replaces an obstructing file the recovery tree holds, so the swap can be undone (S01)', async () => {
    const repo = gitRepo()
    // Turn 1: `obj/a` is a tracked file in a directory.
    mkdirSync(join(repo, 'obj'))
    writeFileSync(join(repo, 'obj', 'a'), 'directory content\n', 'utf8')
    git(repo, 'add', '-A')
    git(repo, 'commit', '-qm', 'obj/a is tracked')
    const turn1 = await snapshotWorkingTree(repo)
    expect(turn1.ok).toBe(true)

    // Turn 2: `obj` is a tracked regular file (not ignored), so the recovery tree holds
    // its bytes and `/rewind 0` can bring them back.
    rmSync(join(repo, 'obj'), { recursive: true, force: true })
    writeFileSync(join(repo, 'obj'), 'tracked file bytes\n', 'utf8')
    git(repo, 'add', '-A')
    git(repo, 'commit', '-qm', 'obj is a file')
    const turn2 = await snapshotWorkingTree(repo)
    expect(turn2.ok).toBe(true)
    expect(await gitTreePaths(repo, turn2.tree as string)).toContain('obj')

    const restored = await restoreGitTree(repo, turn1.tree as string, { currentTree: turn2.tree as string })
    expect(restored.ok).toBe(true)
    expect(lstatSync(join(repo, 'obj')).isDirectory()).toBe(true)
    expect(readFileSync(join(repo, 'obj', 'a'), 'utf8')).toBe('directory content\n')

    // And the recovery tree puts the file back: the swap is reversible.
    const undone = await restoreGitTree(repo, turn2.tree as string, { currentTree: turn1.tree as string })
    expect(undone.ok).toBe(true)
    expect(lstatSync(join(repo, 'obj')).isFile()).toBe(true)
    expect(readFileSync(join(repo, 'obj'), 'utf8')).toBe('tracked file bytes\n')
  })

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

  it('keeps an embedded repository created after the recovery snapshot too (S02)', async () => {
    const repo = gitRepo()
    // Turn 1: `d` is a regular tracked file.
    writeFileSync(join(repo, 'd'), 'plain file\n', 'utf8')
    git(repo, 'add', '-A')
    git(repo, 'commit', '-qm', 'd is a file')
    const turn1 = await snapshotWorkingTree(repo)
    expect(turn1.ok).toBe(true)

    // A nested repository that no tree lists at all (created after the recovery snapshot):
    // its path is `d` in the target tree, so the checkout would delete it.
    rmSync(join(repo, 'd'), { force: true })
    mkdirSync(join(repo, 'd'))
    git(join(repo, 'd'), 'init', '-q')
    git(join(repo, 'd'), 'config', 'user.email', 'test@example.invalid')
    git(join(repo, 'd'), 'config', 'user.name', 'Test')
    writeFileSync(join(repo, 'd', 'nested.txt'), 'inner work\n', 'utf8')
    git(join(repo, 'd'), 'add', '-A')
    git(join(repo, 'd'), 'commit', '-qm', 'nested commit')
    const nestedHead = git(join(repo, 'd'), 'rev-parse', 'HEAD')
    // The recovery point is turn 1 itself (nothing gitlinks `d` yet).
    const restored = await restoreGitTree(repo, turn1.tree as string, { currentTree: turn1.tree as string })
    expect(restored.ok).toBe(false)
    expect(restored.error).toMatch(/embedded git repository/)
    expect(restored.restored).toBe(0)
    expect(git(join(repo, 'd'), 'rev-parse', 'HEAD')).toBe(nestedHead)
    expect(readFileSync(join(repo, 'd', 'nested.txt'), 'utf8')).toBe('inner work\n')
  }, 30_000)
})

describe('git failure text in notices (audit B25)', () => {
  it('keeps only the first non-empty line of git stderr, with its whitespace collapsed', () => {
    // Git prints as many lines as it likes for one failure; a notice carries one line.
    const stderr = '\n  error: inflate:\tdata stream error\nfatal: loose object abc is corrupt\n'
    expect(gitDetail(stderr, 'failed')).toBe('error: inflate: data stream error')
    // Nothing visible in it: the caller's own wording stands.
    expect(gitDetail('', 'git write-tree failed')).toBe('git write-tree failed')
    expect(gitDetail('   \n\t\n', 'failed')).toBe('failed')
    expect(gitDetail(undefined, 'failed')).toBe('failed')
    // A single runaway line is capped instead of filling the transcript.
    const capped = gitDetail(`error: ${'x'.repeat(500)}`, 'failed')
    expect(capped).toHaveLength(200)
    expect(capped.endsWith('…')).toBe(true)
    expect(capped.startsWith('error: xxx')).toBe(true)
  })

  it('refuses a restore with one line when git prints several for a corrupt pre-rewind tree', async () => {
    const repo = gitRepo()
    const turn1 = await snapshotWorkingTree(repo)
    expect(turn1.ok).toBe(true)
    writeFileSync(join(repo, 'later.txt'), 'created later\n', 'utf8')
    const turn2 = await snapshotWorkingTree(repo)
    expect(turn2.ok).toBe(true)

    // A loose object that is not an object any more: `git ls-tree` answers with several
    // stderr lines (inflate errors, "unable to unpack", "fatal: loose object … corrupt").
    const corrupt = turn2.tree as string
    const object = join(repo, '.git', 'objects', corrupt.slice(0, 2), corrupt.slice(2))
    chmodSync(object, 0o644)
    writeFileSync(object, 'not a zlib stream', 'utf8')

    const restored = await restoreGitTree(repo, turn1.tree as string, { currentTree: corrupt })
    expect(restored.ok).toBe(false)
    const error = restored.error ?? ''
    // One line: this text lands inside `rewind: the working tree was not restored (…)`.
    expect(error).not.toContain('\n')
    expect(error).toMatch(/pre-rewind tree could not be listed/)
    expect(error).toMatch(new RegExp(`git ls-tree could not list tree ${corrupt}: error: `))
    // The restore refused before touching the working tree.
    expect(restored.restored).toBe(0)
    expect(restored.removed).toBe(0)
    expect(readFileSync(join(repo, 'later.txt'), 'utf8')).toBe('created later\n')
  })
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

describe('checkpoint store lock staleness and async wait (audit S19)', () => {
  it('reads the PID from both lock formats and tells a dead one from a live one', () => {
    const { env } = stateEnv()
    const file = checkpointsPath('s-pid', env)
    mkdirSync(dirname(file), { recursive: true })
    const lock = `${file}.lock`
    const dead = deadPid()

    expect(isProcessAlive(process.pid)).toBe(true)
    expect(isProcessAlive(dead)).toBe(false)
    expect(isProcessAlive(0)).toBe(false)

    writeFileSync(lock, `${JSON.stringify({ pid: dead, createdAt: Date.now() })}\n`, 'utf8')
    expect(readLockPid(lock)).toBe(dead)
    expect(isLockStale(lock)).toBe(true)

    // A lock an older build wrote (a bare PID and a newline) reads the same way.
    writeFileSync(lock, `${dead}\n`, 'utf8')
    expect(readLockPid(lock)).toBe(dead)
    expect(isLockStale(lock)).toBe(true)

    // Our own PID is alive, so a lock naming it is not stale however fresh it is.
    writeFileSync(lock, `${JSON.stringify({ pid: process.pid, createdAt: Date.now() })}\n`, 'utf8')
    expect(readLockPid(lock)).toBe(process.pid)
    expect(isLockStale(lock)).toBe(false)

    // Garbage names no PID: only the age can make it stale.
    writeFileSync(lock, 'other writer\n', 'utf8')
    expect(readLockPid(lock)).toBeUndefined()
    expect(isLockStale(lock)).toBe(false)
    rmSync(lock, { force: true })
    // A lock that is gone is not stale (the caller's next attempt creates it).
    expect(isLockStale(lock)).toBe(false)
  })

  it('breaks a fresh lock left by a dead process at once, for both writers', async () => {
    const repo = gitRepo()
    const { env } = stateEnv()
    const file = checkpointsPath('s-dead', env)
    mkdirSync(dirname(file), { recursive: true })
    const lock = `${file}.lock`
    const dead = deadPid()

    // Fresh mtime, dead PID: the old code waited STORE_LOCK_STALE_MS (10 s) before
    // breaking it. It must break immediately.
    writeFileSync(lock, `${JSON.stringify({ pid: dead, createdAt: Date.now() })}\n`, 'utf8')
    const saveStarted = Date.now()
    const saved = saveCheckpoint({ sessionId: 's-dead', turn: 1, tree: 'a'.repeat(40), createdAt: 1 }, env)
    expect(saved.ok).toBe(true)
    expect(Date.now() - saveStarted).toBeLessThan(500)
    expect(existsSync(lock)).toBe(false)
    expect(loadCheckpoints('s-dead', env).map(entry => entry.turn)).toEqual([1])

    // The background capture path breaks it too — and would have failed with "locked by
    // another writer" after the 3 s timeout had it waited instead.
    writeFileSync(lock, `${JSON.stringify({ pid: dead, createdAt: Date.now() })}\n`, 'utf8')
    const captured = await captureTurnCheckpoint({ sessionId: 's-dead', turn: 2, cwd: repo, env })
    expect(captured.ok).toBe(true)
    expect(existsSync(lock)).toBe(false)

    // A legacy bare-PID lock is broken the same way.
    writeFileSync(lock, `${dead}\n`, 'utf8')
    expect(saveCheckpoint({ sessionId: 's-dead', turn: 3, tree: 'c'.repeat(40), createdAt: 3 }, env).ok).toBe(true)
  }, 20_000)

  it('waits for a live writer without blocking the event loop', async () => {
    const repo = gitRepo()
    const { env } = stateEnv()
    const file = checkpointsPath('s-async', env)
    mkdirSync(dirname(file), { recursive: true })
    const lock = `${file}.lock`
    // A live writer (our own PID is alive, so the lock is not stale): it releases the
    // lock shortly, and the capture has to yield while it waits — a synchronous
    // `Atomics.wait` would freeze the timer and then give up after the timeout.
    writeFileSync(lock, `${JSON.stringify({ pid: process.pid, createdAt: Date.now() })}\n`, 'utf8')
    let ticks = 0
    const timer = setInterval(() => { ticks += 1 }, 20)
    const release = setTimeout(() => { rmSync(lock, { force: true }) }, 150)
    try {
      const captured = await captureTurnCheckpoint({ sessionId: 's-async', turn: 1, cwd: repo, env })
      expect(captured.ok).toBe(true)
      expect(ticks).toBeGreaterThan(0)
    } finally {
      clearInterval(timer)
      clearTimeout(release)
      rmSync(lock, { force: true })
    }
  }, 20_000)

  it('names a unique token in the lock so a release can be told from another writer', () => {
    const { env } = stateEnv()
    const file = checkpointsPath('s-token', env)
    mkdirSync(dirname(file), { recursive: true })
    const lock = `${file}.lock`
    // Legacy lock shapes name no token, so they are only ever recognised as stale by age or
    // a dead PID — never treated as ours.
    writeFileSync(lock, '12345\n', 'utf8')
    expect(readLockToken(lock)).toBeUndefined()
    writeFileSync(lock, `${JSON.stringify({ pid: 12345, createdAt: Date.now() })}\n`, 'utf8')
    expect(readLockToken(lock)).toBeUndefined()
    rmSync(lock, { force: true })

    expect(saveCheckpoint({ sessionId: 's-token', turn: 1, tree: 'a'.repeat(40), createdAt: 1 }, env).ok).toBe(true)
    expect(existsSync(lock)).toBe(false)
  })

  it('never breaks the lock while another writer holds the reaper guard', async () => {
    const { env } = stateEnv()
    const file = checkpointsPath('s-reap', env)
    mkdirSync(dirname(file), { recursive: true })
    const lock = `${file}.lock`
    const reap = `${lock}.reap`
    const dead = deadPid()
    writeFileSync(lock, `${JSON.stringify({ pid: dead, createdAt: Date.now() })}\n`, 'utf8')
    // Another writer is breaking this stale lock right now: its guard is fresh, so the
    // lock is its to break and nobody else may unlink it.
    writeFileSync(reap, '', 'utf8')

    const saving = saveCheckpointAsync({ sessionId: 's-reap', turn: 1, tree: 'a'.repeat(40), createdAt: 1 }, env)
    await new Promise<void>(resolveWait => { setTimeout(resolveWait, 150) })
    expect(readLockPid(lock)).toBe(dead)
    expect(existsSync(reap)).toBe(true)

    // The other reaper finishes: with the guard gone the same stale lock is broken now.
    rmSync(reap, { force: true })
    const saved = await saving
    expect(saved.ok).toBe(true)
    expect(loadCheckpoints('s-reap', env).map(entry => entry.turn)).toEqual([1])
    expect(existsSync(lock)).toBe(false)
  }, 20_000)

  it('takes over a reaper guard a dead writer left behind', () => {
    const { env } = stateEnv()
    const file = checkpointsPath('s-reap-stale', env)
    mkdirSync(dirname(file), { recursive: true })
    const lock = `${file}.lock`
    const reap = `${lock}.reap`
    const dead = deadPid()
    writeFileSync(lock, `${JSON.stringify({ pid: dead, createdAt: Date.now() })}\n`, 'utf8')
    writeFileSync(reap, '', 'utf8')
    const old = new Date(Date.now() - 60_000)
    utimesSync(reap, old, old)

    // A guard its holder died with must not block the store forever: it is taken over and
    // the stale lock is broken in the same attempt.
    expect(saveCheckpoint({ sessionId: 's-reap-stale', turn: 1, tree: 'a'.repeat(40), createdAt: 1 }, env).ok).toBe(true)
    expect(loadCheckpoints('s-reap-stale', env).map(entry => entry.turn)).toEqual([1])
    expect(existsSync(lock)).toBe(false)
    expect(existsSync(reap)).toBe(false)
  }, 20_000)

  it('loses no entries when parallel async writers all see the same dead-PID lock', async () => {
    const { env } = stateEnv()
    const sessionId = 's-parallel'
    const file = checkpointsPath(sessionId, env)
    mkdirSync(dirname(file), { recursive: true })
    const lock = `${file}.lock`
    const dead = deadPid()
    writeFileSync(lock, `${JSON.stringify({ pid: dead, createdAt: Date.now() })}\n`, 'utf8')

    // Every writer starts while the dead writer's lock is still there, so all of them see
    // it as stale at once. A check-then-remove break lets one writer drop another's fresh
    // lock and lose that writer's entry; the guarded break must keep every one of them.
    const writers = 8
    const results = await Promise.all(Array.from({ length: writers }, (_, index) =>
      saveCheckpointAsync({
        sessionId,
        turn: index + 1,
        tree: `${String(index + 1).padStart(2, '0')}`.repeat(20).slice(0, 40),
        createdAt: index + 1,
      }, env)))
    expect(results.map(result => result.ok)).toEqual(Array.from({ length: writers }, () => true))
    expect(loadCheckpoints(sessionId, env).map(entry => entry.turn)).toEqual([1, 2, 3, 4, 5, 6, 7, 8])
    expect(existsSync(lock)).toBe(false)
    expect(existsSync(`${lock}.reap`)).toBe(false)
  }, 30_000)

  it('loses no entries when separate processes race for a dead-PID lock', async () => {
    const { env } = stateEnv()
    const sessionId = 's-processes'
    const file = checkpointsPath(sessionId, env)
    mkdirSync(dirname(file), { recursive: true })
    const lock = `${file}.lock`
    const dead = deadPid()
    writeFileSync(lock, `${JSON.stringify({ pid: dead, createdAt: Date.now() })}\n`, 'utf8')
    const moduleUrl = pathToFileURL(resolve(__dirname, '..', 'src', 'state', 'checkpoints.ts')).href

    // Real processes, each its own PID: the interleaving the guard exists for is
    // cross-process (one writer's `rm` landing between another's `rm` and `wx` create).
    // They wait on a `go` file so every one of them reaches the lock in the same instant —
    // staggered process startup would otherwise hide the race.
    const writers = 6
    // A burst of saves per child: one lock acquisition is too short a critical section for
    // two processes to collide in, a burst of them collides quickly.
    const perChild = 8
    const goFile = join(dirname(file), 'go')
    const readyFiles = Array.from({ length: writers }, (_, index) => join(dirname(file), `ready-${index + 1}`))
    const children = Array.from({ length: writers }, (_, index) => {
      const firstTurn = index * perChild + 1
      const script = [
        `import { existsSync, writeFileSync } from 'node:fs'`,
        `const { saveCheckpoint } = await import(${JSON.stringify(moduleUrl)})`,
        `writeFileSync(${JSON.stringify(readyFiles[index])}, 'ready\\n')`,
        `while (!existsSync(${JSON.stringify(goFile)})) { await new Promise(r => { setTimeout(r, 1) }) }`,
        `const results = []`,
        `for (let k = 0; k < ${perChild}; k += 1) {`,
        `  const turn = ${firstTurn} + k`,
        `  const tree = String(turn).padStart(2, '0').repeat(20).slice(0, 40)`,
        `  results.push(saveCheckpoint({ sessionId: ${JSON.stringify(sessionId)}, turn, tree, createdAt: turn }, process.env))`,
        `}`,
        'process.stdout.write(JSON.stringify({ ok: results.every(result => result.ok), failed: results.filter(result => !result.ok) }))',
      ].join('\n')
      const child = spawn(process.execPath, ['--input-type=module', '-e', script], {
        env: { ...process.env, ...env },
        stdio: ['ignore', 'pipe', 'pipe'],
      })
      let out = ''
      let err = ''
      child.stdout?.on('data', (chunk: Buffer) => { out += chunk.toString('utf8') })
      child.stderr?.on('data', (chunk: Buffer) => { err += chunk.toString('utf8') })
      return new Promise<{ ok: boolean; out: string; err: string }>((resolveChild) => {
        child.on('close', () => {
          let ok = false
          try { ok = JSON.parse(out).ok === true } catch { ok = false }
          resolveChild({ ok, out, err })
        })
      })
    })
    // Let every child boot and park on the barrier, then release them in the same instant.
    const readyDeadline = Date.now() + 20_000
    while (Date.now() < readyDeadline && readyFiles.some(ready => !existsSync(ready))) {
      await new Promise<void>(resolveWait => { setTimeout(resolveWait, 10) })
    }
    writeFileSync(goFile, 'go\n', 'utf8')
    const results = await Promise.all(children)
    expect(results.map(result => result.ok), JSON.stringify(results)).toEqual(Array.from({ length: writers }, () => true))
    const expected = Array.from({ length: writers * perChild }, (_, index) => index + 1)
    expect(loadCheckpoints(sessionId, env).map(entry => entry.turn)).toEqual(expected)
    expect(existsSync(lock)).toBe(false)
    expect(existsSync(`${lock}.reap`)).toBe(false)
  }, 60_000)
})

describe('submodule safety (audit B21)', () => {
  it('restores around a submodule without deleting or clobbering it', async () => {
    const upstream = tempDir('dsh-tui-checkpoint-sub-')
    git(upstream, 'init', '-q')
    git(upstream, 'config', 'user.email', 'test@example.invalid')
    git(upstream, 'config', 'user.name', 'Test')
    writeFileSync(join(upstream, 's.txt'), 'sub\n', 'utf8')
    git(upstream, 'add', '-A')
    git(upstream, 'commit', '-qm', 'sub')

    const repo = gitRepo()
    git(repo, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', upstream, 'sub')
    git(repo, 'commit', '-qm', 'add submodule')

    const turn1 = await snapshotWorkingTree(repo)
    expect(turn1.ok).toBe(true)
    // The gitlink is a directory in the work tree, not a file: the entry listing keeps
    // it apart from the tree's regular files.
    const entries = await gitTreeEntriesResult(repo, turn1.tree as string)
    expect(entries.ok).toBe(true)
    if (!entries.ok) return
    expect(entries.gitlinks.has('sub')).toBe(true)
    expect(entries.paths).not.toContain('sub')
    expect(entries.paths).toContain('.gitmodules')
    expect(entries.paths).toContain('a.txt')

    // A later turn edits both a regular file and the submodule's own contents.
    writeFileSync(join(repo, 'a.txt'), 'two\n', 'utf8')
    writeFileSync(join(repo, 'sub', 'new.txt'), 'inside\n', 'utf8')
    const turn2 = await snapshotWorkingTree(repo)
    expect(turn2.ok).toBe(true)

    const restored = await restoreGitTree(repo, turn1.tree as string, { currentTree: turn2.tree as string })
    expect(restored.ok).toBe(true)
    expect(readFileSync(join(repo, 'a.txt'), 'utf8')).toBe('one\n')
    // The submodule directory and its plain files are untouched.
    expect(existsSync(join(repo, 'sub', 's.txt'))).toBe(true)
    expect(existsSync(join(repo, 'sub', 'new.txt'))).toBe(true)
    expect(git(repo, 'submodule', 'status')).toMatch(/^[0-9a-f]{40} sub\b/)
  }, 30_000)
})

describe('sparse-checkout safety (audit B22)', () => {
  it('keeps a skip-worktree path in the snapshot and never materialises it on restore', async () => {
    const repo = tempDir('dsh-tui-checkpoint-sparse-')
    git(repo, 'init', '-q')
    git(repo, 'config', 'user.email', 'test@example.invalid')
    git(repo, 'config', 'user.name', 'Test')
    writeFileSync(join(repo, 'in.txt'), 'original\n', 'utf8')
    writeFileSync(join(repo, 'out.txt'), 'outside the cone\n', 'utf8')
    git(repo, 'add', '-A')
    git(repo, 'commit', '-qm', 'init')

    // Sparse checkout: out.txt is tracked but deliberately absent from disk.
    git(repo, 'update-index', '--skip-worktree', 'out.txt')
    rmSync(join(repo, 'out.txt'), { force: true })

    const turn1 = await snapshotWorkingTree(repo)
    expect(turn1.ok).toBe(true)
    const turn1Paths = await gitTreePaths(repo, turn1.tree as string)
    // The out-of-cone path is still part of the snapshot, with its tracked content —
    // it must not be recorded as deleted because it is missing from disk.
    expect(turn1Paths).toContain('out.txt')
    expect(git(repo, 'show', `${turn1.tree as string}:out.txt`)).toBe('outside the cone')

    writeFileSync(join(repo, 'in.txt'), 'changed\n', 'utf8')
    const turn2 = await snapshotWorkingTree(repo)
    expect(turn2.ok).toBe(true)
    expect(await gitTreePaths(repo, turn2.tree as string)).toContain('out.txt')

    const restored = await restoreGitTree(repo, turn1.tree as string, { currentTree: turn2.tree as string })
    expect(restored.ok).toBe(true)
    expect(readFileSync(join(repo, 'in.txt'), 'utf8')).toBe('original\n')
    // out.txt stays out of the cone: the restore neither writes it back nor drops the
    // skip-worktree bit from the real index.
    expect(existsSync(join(repo, 'out.txt'))).toBe(false)
    expect(git(repo, 'ls-files', '-v', 'out.txt')).toBe('S out.txt')
  }, 30_000)
})

describe('repository-local excludes (audit S10)', () => {
  it('leaves a file matched only by .git/info/exclude in place across a rewind', async () => {
    const repo = gitRepo()
    writeFileSync(join(repo, '.git', 'info', 'exclude'), 'local-only.txt\n', 'utf8')

    // Turn 1: the excluded file does not exist yet.
    const turn1 = await snapshotWorkingTree(repo)
    expect(turn1.ok).toBe(true)

    // Turn 2: the file is there and even force-added to the index, so the pre-rewind
    // snapshot does list it — which makes it a deletion candidate for the restore, and
    // only the exclude rules keep it from being removed.
    writeFileSync(join(repo, 'local-only.txt'), 'keep me\n', 'utf8')
    git(repo, 'add', '-f', 'local-only.txt')
    writeFileSync(join(repo, 'a.txt'), 'two\n', 'utf8')
    const turn2 = await snapshotWorkingTree(repo)
    expect(turn2.ok).toBe(true)
    expect(await gitTreePaths(repo, turn2.tree as string)).toContain('local-only.txt')

    const restored = await restoreGitTree(repo, turn1.tree as string, { currentTree: turn2.tree as string })
    expect(restored.ok).toBe(true)
    expect(readFileSync(join(repo, 'a.txt'), 'utf8')).toBe('one\n')
    expect(readFileSync(join(repo, 'local-only.txt'), 'utf8')).toBe('keep me\n')
  }, 30_000)
})

describe('checkpoint state directory (XDG_STATE_HOME validation)', () => {
  it('ignores an empty or relative XDG_STATE_HOME and falls back to ~/.local/state', () => {
    const home = mkdtempSync(join(tmpdir(), 'dsh-tui-checkpoints-'))
    expect(checkpointsDir({ HOME: home, XDG_STATE_HOME: '/var/state' } as NodeJS.ProcessEnv))
      .toBe(join('/var/state', 'dsh-tui', 'checkpoints'))
    for (const xdg of ['', '   ', 'relative/state']) {
      expect(checkpointsDir({ HOME: home, XDG_STATE_HOME: xdg } as NodeJS.ProcessEnv))
        .toBe(join(home, '.local', 'state', 'dsh-tui', 'checkpoints'))
    }
  })
})

describe('staged pending rewind marker', () => {
  /** A well-formed staged-rewind record; overrides drive the malformed cases. */
  function pending(overrides: Record<string, unknown> = {}): PendingRewindRecord {
    return {
      fromSessionId: 'parent-s',
      childSessionId: 'child-s',
      targetTurn: 1,
      tree: 'a'.repeat(40),
      currentTree: 'b'.repeat(40),
      repoRoot: '/repo',
      infoExclude: 'local.txt\n',
      createdAt: 1_700_000_000_000,
      ...overrides,
    } as PendingRewindRecord
  }

  it('writes a 0600 sidecar that survives every checkpoint writer and a legacy store rewrite', () => {
    const { env } = stateEnv()
    expect(saveCheckpoint({ sessionId: 'child-s', turn: 1, tree: 'c'.repeat(40), createdAt: 1 }, env).ok).toBe(true)
    expect(savePendingRewind('child-s', pending(), env).ok).toBe(true)

    const file = checkpointsPath('child-s', env)
    const sidecar = pendingRewindPath('child-s', env)
    expect(sidecar).toBe(join(dirname(file), 'child-s.pending-rewind.json'))
    // The marker lives beside the store, never inside it: the v2 envelope is untouched.
    const raw = JSON.parse(readFileSync(file, 'utf8')) as {
      version: number
      entries: unknown[]
      pendingRewind?: Record<string, unknown>
    }
    expect(CHECKPOINT_STORE_VERSION).toBe(2)
    expect(raw.version).toBe(2)
    expect(raw.entries).toHaveLength(1)
    expect(raw.pendingRewind).toBeUndefined()
    // The sidecar stays owner-private.
    expect(statSync(sidecar).mode & 0o777).toBe(0o600)
    expect(loadPendingRewind('child-s', env)).toEqual(pending())

    // Every other writer leaves the sidecar alone rather than dropping it: a new
    // checkpoint, a rewind state, and a prune that empties the entry list.
    expect(saveCheckpoint({ sessionId: 'child-s', turn: 2, tree: 'd'.repeat(40), createdAt: 2 }, env).ok).toBe(true)
    expect(loadPendingRewind('child-s', env)).toEqual(pending())
    expect(saveRewindState('child-s', 2, 'e'.repeat(40), env).ok).toBe(true)
    expect(loadPendingRewind('child-s', env)).toEqual(pending())
    expect(pruneCheckpoints('child-s', 0, env).ok).toBe(true)
    expect(loadPendingRewind('child-s', env)).toEqual(pending())
    expect(loadCheckpoints('child-s', env)).toEqual([])

    // L8: a build that predates the marker rewrites the store as a bare
    // `{ version: 2, entries: [...] }` envelope — it has never heard of `pendingRewind` —
    // and the marker survives because it was never in that file.
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, `${JSON.stringify({
      version: 2,
      entries: [{ sessionId: 'child-s', turn: 1, tree: 'c'.repeat(40), createdAt: 1 }],
    }, null, 2)}\n`, 'utf8')
    expect(loadPendingRewind('child-s', env)).toEqual(pending())
    expect(loadCheckpoints('child-s', env).map(entry => entry.turn)).toEqual([1])
  })

  it('clears only the marker, keeps the entries, and never invents a store', () => {
    const { env } = stateEnv()
    expect(saveCheckpoint({ sessionId: 'clear-s', turn: 1, tree: 'a'.repeat(40), createdAt: 1 }, env).ok).toBe(true)
    expect(savePendingRewind('clear-s', pending(), env).ok).toBe(true)

    expect(clearPendingRewind('clear-s', env).ok).toBe(true)
    expect(loadPendingRewind('clear-s', env)).toBeUndefined()
    expect(existsSync(pendingRewindPath('clear-s', env))).toBe(false)
    // The checkpoint entries are exactly as they were.
    expect(loadCheckpoints('clear-s', env).map(entry => entry.turn)).toEqual([1])
    // Clearing an absent marker is a no-op, not a failure.
    expect(clearPendingRewind('clear-s', env).ok).toBe(true)

    // A marker staged for a session with no checkpoints creates only the sidecar;
    // clearing it takes the sidecar and leaves no store behind.
    expect(savePendingRewind('lonely-s', pending(), env).ok).toBe(true)
    expect(existsSync(pendingRewindPath('lonely-s', env))).toBe(true)
    expect(existsSync(checkpointsPath('lonely-s', env))).toBe(false)
    expect(clearPendingRewind('lonely-s', env).ok).toBe(true)
    expect(existsSync(pendingRewindPath('lonely-s', env))).toBe(false)
    expect(loadPendingRewind('lonely-s', env)).toBeUndefined()

    // A marker an earlier build wrote inside the envelope clears out of it too, keeping
    // every entry; a store holding nothing but that marker is removed.
    const { env: legacyEnv } = stateEnv()
    const legacyStore = checkpointsPath('legacy-s', legacyEnv)
    mkdirSync(dirname(legacyStore), { recursive: true })
    writeFileSync(legacyStore, `${JSON.stringify({
      version: 2,
      entries: [{ sessionId: 'legacy-s', turn: 1, tree: 'a'.repeat(40), createdAt: 1 }],
      pendingRewind: pending(),
    }, null, 2)}\n`, 'utf8')
    expect(loadPendingRewind('legacy-s', legacyEnv)).toEqual(pending())
    expect(clearPendingRewind('legacy-s', legacyEnv).ok).toBe(true)
    expect(loadPendingRewind('legacy-s', legacyEnv)).toBeUndefined()
    const cleaned = JSON.parse(readFileSync(legacyStore, 'utf8')) as { entries: unknown[]; pendingRewind?: unknown }
    expect(cleaned.pendingRewind).toBeUndefined()
    expect(cleaned.entries).toHaveLength(1)
  })

  it('rejects malformed markers and drops a corrupt one from disk without losing entries', () => {
    const { env } = stateEnv()
    const malformed: unknown[] = [
      pending({ tree: 'zz'.repeat(20) }), pending({ tree: 'a'.repeat(39) }), pending({ tree: 'a'.repeat(65) }),
      pending({ tree: 'HEAD' }), pending({ tree: '' }), pending({ tree: undefined }),
      pending({ currentTree: 'b'.repeat(39) }), pending({ currentTree: undefined }),
      pending({ repoRoot: '' }), pending({ repoRoot: undefined }),
      pending({ targetTurn: 0 }), pending({ targetTurn: 'one' }), pending({ targetTurn: Number.NaN }),
      // A turn is never rounded: 1.5 used to be floored to 1 (and -0.5 to 0) before the
      // marker was validated, aiming a restore at a turn the record never named.
      pending({ targetTurn: 1.5 }), pending({ targetTurn: -0.5 }), pending({ targetTurn: 2 ** 53 }),
      pending({ childSessionId: '' }), pending({ fromSessionId: '' }),
      pending({ createdAt: Number.NaN }), pending({ infoExclude: 42 }),
      null, 'marker', [],
    ]
    for (const record of malformed) {
      const result = savePendingRewind('bad-s', record as PendingRewindRecord, env)
      expect(result.ok, JSON.stringify(record)).toBe(false)
      expect(result.error, JSON.stringify(record)).toBeTruthy()
    }
    // Nothing was staged by any of the refused writes: no sidecar, no store.
    expect(loadPendingRewind('bad-s', env)).toBeUndefined()
    expect(existsSync(pendingRewindPath('bad-s', env))).toBe(false)
    expect(existsSync(checkpointsPath('bad-s', env))).toBe(false)

    // Uppercase and 64-hex object ids are accepted (git takes either spelling).
    const upper = pending({ tree: 'A'.repeat(40), currentTree: 'F'.repeat(64), infoExclude: undefined })
    expect(savePendingRewind('bad-s', upper, env).ok).toBe(true)
    expect(loadPendingRewind('bad-s', env)).toEqual({
      fromSessionId: 'parent-s', childSessionId: 'child-s', targetTurn: 1,
      tree: 'A'.repeat(40), currentTree: 'F'.repeat(64), repoRoot: '/repo',
      createdAt: 1_700_000_000_000,
    })

    // A hand-edited corrupt marker on disk: the checkpoint entries still read, and the
    // untrustworthy marker is dropped rather than repaired into some other restore.
    const { env: corruptEnv } = stateEnv()
    const file = checkpointsPath('corrupt-s', corruptEnv)
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, `${JSON.stringify({
      version: 2,
      entries: [{ sessionId: 'corrupt-s', turn: 1, tree: 'a'.repeat(40), createdAt: 1 }],
      pendingRewind: { ...pending(), tree: 'not-a-tree' },
    }, null, 2)}\n`, 'utf8')
    expect(loadPendingRewind('corrupt-s', corruptEnv)).toBeUndefined()
    expect(loadCheckpoints('corrupt-s', corruptEnv).map(entry => entry.turn)).toEqual([1])

    // A marker inside the store envelope (written by an earlier build, sidecar absent) is
    // still read — an upgrade finishes a rewind staged before it — and the sidecar wins
    // when both exist.
    const { env: inlineEnv } = stateEnv()
    const inlineStore = checkpointsPath('inline-s', inlineEnv)
    mkdirSync(dirname(inlineStore), { recursive: true })
    writeFileSync(inlineStore, `${JSON.stringify({
      version: 2,
      entries: [{ sessionId: 'inline-s', turn: 1, tree: 'a'.repeat(40), createdAt: 1 }],
      pendingRewind: pending(),
    }, null, 2)}\n`, 'utf8')
    expect(loadPendingRewind('inline-s', inlineEnv)).toEqual(pending())
    const staged = pending({ tree: 'f'.repeat(40), targetTurn: 2 })
    expect(savePendingRewind('inline-s', staged, inlineEnv).ok).toBe(true)
    expect(loadPendingRewind('inline-s', inlineEnv)).toEqual(staged)

    // A corrupt sidecar is dropped the same way: the entries stay, the marker does not.
    const { env: sidecarEnv } = stateEnv()
    expect(saveCheckpoint({ sessionId: 'bad-sidecar', turn: 1, tree: 'a'.repeat(40), createdAt: 1 }, sidecarEnv).ok).toBe(true)
    const sidecarFile = pendingRewindPath('bad-sidecar', sidecarEnv)
    writeFileSync(sidecarFile, `${JSON.stringify({ version: 1, pendingRewind: { ...pending(), tree: 'oops' } })}\n`, 'utf8')
    expect(loadPendingRewind('bad-sidecar', sidecarEnv)).toBeUndefined()
    expect(loadCheckpoints('bad-sidecar', sidecarEnv).map(entry => entry.turn)).toEqual([1])
    // A sidecar from a newer build reads as no marker rather than as a record to act on.
    writeFileSync(sidecarFile, `${JSON.stringify({ version: 99, pendingRewind: pending() })}\n`, 'utf8')
    expect(loadPendingRewind('bad-sidecar', sidecarEnv)).toBeUndefined()
  })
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

  it('reports a pruned, unpinned tree before anything is written (control)', async () => {
    const repo = gitRepo()
    const { env } = stateEnv()
    const session = 'sess-no-pin'
    writeFileSync(join(repo, 'a.txt'), 'unpinned work\n', 'utf8')
    const snap = await snapshotWorkingTree(repo)
    const tree = snap.tree as string
    // Saved without a `repoRoot` (the legacy shape): there is no work tree to pin it in.
    expect(saveCheckpoint({ sessionId: session, turn: 1, tree, createdAt: 1 }, env).ok).toBe(true)
    expect(pinRefs(repo).filter(line => line.includes(`/checkpoints/${session}/`))).toEqual([])

    writeFileSync(join(repo, 'a.txt'), 'committed later\n', 'utf8')
    git(repo, 'add', '-A')
    git(repo, 'commit', '-qm', 'later')
    pruneEverything(repo)

    // The store still names the tree, but the object is gone: the availability check says
    // so before a rewind forks the session, and the restore fails closed with the reason.
    expect(loadCheckpoints(session, env)[0]?.tree).toBe(tree)
    const availability = await ensureCheckpointTreeAvailable(repo, tree)
    expect(availability.ok).toBe(false)
    expect(availability.available).toBe(false)
    expect(availability.error).toContain('not in this repository')
    const restored = await restoreGitTree(repo, tree)
    expect(restored.ok).toBe(false)
    expect(restored.error).toContain('not in this repository')
  }, 30_000)

  it('clears the undo state a refused /rewind 0 recorded, field and pin (M02)', async () => {
    const repo = gitRepo()
    const { env } = stateEnv()
    const session = 'sess-clear'
    writeFileSync(join(repo, 'a.txt'), 'turn one\n', 'utf8')
    const turn1 = await snapshotWorkingTree(repo)
    writeFileSync(join(repo, 'a.txt'), 'snapshot the refusal recorded\n', 'utf8')
    const snapshot = await snapshotWorkingTree(repo)
    expect(saveCheckpoint({ sessionId: session, turn: 1, tree: turn1.tree, createdAt: 1, repoRoot: turn1.repoRoot }, env).ok).toBe(true)
    expect(saveRewindState(session, 1, snapshot.tree as string, env, () => 42, snapshot.repoRoot).ok).toBe(true)
    // The save set the field and moved the undo pin onto the snapshot.
    expect(loadCheckpoints(session, env)[0]?.rewind?.tree).toBe(snapshot.tree)
    expect(pinRefs(repo)).toContain(`${checkpointPinRef(session, 'turn-1-rewind')} ${snapshot.tree}`)

    expect(clearRewindState(session, 1, env).ok).toBe(true)
    const entry = loadCheckpoints(session, env)[0]
    // The entry keeps its own tree and loses only the `rewind` field …
    expect(entry?.tree).toBe(turn1.tree)
    expect(entry?.rewind).toBeUndefined()
    // … and the pin the save put on the snapshot is released, while the checkpoint's stays.
    expect(pinRefs(repo).filter(line => line.includes(`/checkpoints/${session}/`)))
      .toEqual([`${checkpointPinRef(session, 'turn-1')} ${turn1.tree}`])
    // Clearing twice is a no-op, and a turn with no undo state at all is not an error.
    expect(clearRewindState(session, 1, env).ok).toBe(true)
    expect(clearRewindState(session, 7, env).ok).toBe(true)
    expect(clearRewindState(session, 0, env).ok).toBe(false)
  })

  it('drops an entry that only the undo save created (M02)', async () => {
    const repo = gitRepo()
    const { env } = stateEnv()
    const session = 'sess-clear-new'
    writeFileSync(join(repo, 'a.txt'), 'snapshot\n', 'utf8')
    const snapshot = await snapshotWorkingTree(repo)
    // A session with no checkpoint for this turn: saveRewindState creates the entry.
    expect(saveRewindState(session, 3, snapshot.tree as string, env, () => 9, snapshot.repoRoot).ok).toBe(true)
    expect(loadCheckpoints(session, env).map(entry => entry.turn)).toEqual([3])
    expect(clearRewindState(session, 3, env).ok).toBe(true)
    expect(loadCheckpoints(session, env)).toEqual([])
    expect(pinRefs(repo).filter(line => line.includes(`/checkpoints/${session}/`))).toEqual([])
  })

  it('pins a pre-rewind undo tree and releases every pin when the store is pruned away', async () => {
    const repo = gitRepo()
    const { env } = stateEnv()
    const session = 'sess-undo'
    const other = 'sess-other'
    // Two turns' trees: the checkpoint, and the state a rewind left behind (the undo tree).
    writeFileSync(join(repo, 'a.txt'), 'turn one\n', 'utf8')
    const turn1 = await snapshotWorkingTree(repo)
    writeFileSync(join(repo, 'a.txt'), 'before the rewind\n', 'utf8')
    const undo = await snapshotWorkingTree(repo)
    expect(saveCheckpoint({ sessionId: session, turn: 1, tree: turn1.tree, createdAt: 1, repoRoot: turn1.repoRoot }, env).ok).toBe(true)
    expect(saveRewindState(session, 1, undo.tree as string, env, () => 1_700_000_000_000, undo.repoRoot).ok).toBe(true)
    // Another session's pin in the same repository must survive this one's cleanup.
    expect(saveCheckpoint({ sessionId: other, turn: 1, tree: turn1.tree, createdAt: 1, repoRoot: turn1.repoRoot }, env).ok).toBe(true)

    const mine = pinRefs(repo).filter(line => line.includes(`/checkpoints/${session}/`))
    expect(mine).toContain(`${checkpointPinRef(session, 'turn-1')} ${turn1.tree}`)
    expect(mine).toContain(`${checkpointPinRef(session, 'turn-1-rewind')} ${undo.tree}`)

    writeFileSync(join(repo, 'a.txt'), 'committed later\n', 'utf8')
    git(repo, 'add', '-A')
    git(repo, 'commit', '-qm', 'later')
    pruneEverything(repo)
    // Both the checkpoint tree and the undo tree are still there after the gc.
    expect((await ensureCheckpointTreeAvailable(repo, turn1.tree as string)).available).toBe(true)
    expect((await ensureCheckpointTreeAvailable(repo, undo.tree as string)).available).toBe(true)

    // Pruning the session's store away releases every pin it held — and only its own.
    expect(pruneCheckpoints(session, 0, env).ok).toBe(true)
    expect(existsSync(checkpointsPath(session, env))).toBe(false)
    expect(pinRefs(repo).filter(line => line.includes(`/checkpoints/${session}/`))).toEqual([])
    expect(pinRefs(repo)).toContain(`${checkpointPinRef(other, 'turn-1')} ${turn1.tree}`)
    // With no pin left, the next gc really drops the objects.
    pruneEverything(repo)
    expect(treeInStore(repo, undo.tree as string)).toBe(false)
  }, 30_000)

  it('pins the two trees of a staged /rewind marker and releases them when it is cleared', async () => {
    const repo = gitRepo()
    const { env } = stateEnv()
    const session = 'sess-pending'
    writeFileSync(join(repo, 'a.txt'), 'rewind target\n', 'utf8')
    const target = await snapshotWorkingTree(repo)
    writeFileSync(join(repo, 'a.txt'), 'recovery point\n', 'utf8')
    const recovery = await snapshotWorkingTree(repo)
    const record: PendingRewindRecord = {
      fromSessionId: 'parent-sess',
      childSessionId: session,
      targetTurn: 1,
      tree: target.tree as string,
      currentTree: recovery.tree as string,
      repoRoot: recovery.repoRoot as string,
      createdAt: 1_700_000_000_000,
    }
    expect(savePendingRewind(session, record, env).ok).toBe(true)
    const mine = pinRefs(repo).filter(line => line.includes(`/checkpoints/${session}/`))
    expect(mine).toContain(`${checkpointPinRef(session, 'pending-tree')} ${target.tree}`)
    expect(mine).toContain(`${checkpointPinRef(session, 'pending-current')} ${recovery.tree}`)

    writeFileSync(join(repo, 'a.txt'), 'committed later\n', 'utf8')
    git(repo, 'add', '-A')
    git(repo, 'commit', '-qm', 'later')
    pruneEverything(repo)
    // A crash-recovery restore still has both trees after the gc.
    expect((await ensureCheckpointTreeAvailable(repo, target.tree as string)).available).toBe(true)
    expect((await ensureCheckpointTreeAvailable(repo, recovery.tree as string)).available).toBe(true)

    // Clearing the marker (the rewind finished, or was abandoned) releases both pins.
    expect(clearPendingRewind(session, env).ok).toBe(true)
    expect(pinRefs(repo).filter(line => line.includes(`/checkpoints/${session}/`))).toEqual([])
    pruneEverything(repo)
    expect(treeInStore(repo, target.tree as string)).toBe(false)
    expect(treeInStore(repo, recovery.tree as string)).toBe(false)
  }, 30_000)

  it('releases the pin of a turn the 50-turn cap drops', async () => {
    const repo = gitRepo()
    const { env } = stateEnv()
    const session = 'sess-cap-pins'
    writeFileSync(join(repo, 'a.txt'), 'capped tree\n', 'utf8')
    const snap = await snapshotWorkingTree(repo)
    const tree = snap.tree as string
    for (let turn = 1; turn <= MAX_CHECKPOINTS_PER_SESSION; turn += 1) {
      expect(saveCheckpoint({ sessionId: session, turn, tree, createdAt: turn, repoRoot: snap.repoRoot }, env).ok).toBe(true)
    }
    expect(pinRefs(repo)).toContain(`${checkpointPinRef(session, 'turn-1')} ${tree}`)

    // One more captured turn pushes turn 1 out of the 50-turn window: its pin goes too.
    expect(saveCheckpoint({
      sessionId: session, turn: MAX_CHECKPOINTS_PER_SESSION + 1, tree, createdAt: 51, repoRoot: snap.repoRoot,
    }, env).ok).toBe(true)
    const mine = pinRefs(repo).filter(line => line.includes(`/checkpoints/${session}/`)).map(line => line.split(' ')[0])
    expect(mine).not.toContain(checkpointPinRef(session, 'turn-1'))
    expect(mine).toContain(checkpointPinRef(session, `turn-${MAX_CHECKPOINTS_PER_SESSION + 1}`))
    expect(mine).toHaveLength(MAX_CHECKPOINTS_PER_SESSION)
  }, 60_000)

  it('never runs a repository hook through git update-ref while pinning (fail closed)', async () => {
    const repo = gitRepo()
    const { env } = stateEnv()
    writeFileSync(join(repo, 'a.txt'), 'hooked\n', 'utf8')
    const snap = await snapshotWorkingTree(repo)
    const tree = snap.tree as string
    const markers = tempDir('dsh-tui-pin-hooks-')
    const ran = join(markers, 'ran')
    const hook = join(repo, '.git', 'hooks', 'reference-transaction')
    writeFileSync(hook, `#!/bin/sh\ntouch '${ran}'\ncat >/dev/null\n`, 'utf8')
    chmodSync(hook, 0o755)

    // Control: a plain `git update-ref` in this repository does run the hook.
    execFileSync('git', ['-C', repo, 'update-ref', 'refs/heads/pin-control', git(repo, 'rev-parse', 'HEAD')])
    expect(existsSync(ran)).toBe(true)
    rmSync(ran, { force: true })

    // The pin is neutralised (core.hooksPath=/dev/null through GIT_CONFIG_COUNT): the hook
    // never runs, and the ref still lands on the tree.
    expect(pinCheckpointTree(repo, 'sess-hook', 'turn-1', tree, env)).toEqual({ ok: true })
    expect(existsSync(ran)).toBe(false)
    expect(git(repo, 'for-each-ref', '--format=%(objectname)', checkpointPinRef('sess-hook', 'turn-1'))).toBe(tree)

    // Unpinning is neutralised the same way.
    expect(unpinCheckpointTree(repo, 'sess-hook', 'turn-1', env)).toEqual({ ok: true })
    expect(existsSync(ran)).toBe(false)
    expect(pinRefs(repo).filter(line => line.includes('/checkpoints/sess-hook/'))).toEqual([])
  }, 30_000)

  it('validates the pin arguments and unpins a whole session on request', async () => {
    const repo = gitRepo()
    const { env } = stateEnv()
    writeFileSync(join(repo, 'a.txt'), 'validated\n', 'utf8')
    const snap = await snapshotWorkingTree(repo)
    const tree = snap.tree as string

    // A malformed tree id, a placeholder id whose object is absent, and an empty root or
    // session are all refused rather than written as a ref (git refuses to point a ref at
    // an object it does not hold).
    expect(pinCheckpointTree(repo, 'sess-v', 'turn-1', 'not-a-tree', env).ok).toBe(false)
    expect(pinCheckpointTree(repo, 'sess-v', 'turn-1', 'a'.repeat(40), env).ok).toBe(false)
    expect(pinCheckpointTree('', 'sess-v', 'turn-1', tree, env).ok).toBe(false)
    expect(pinCheckpointTree(repo, '', 'turn-1', tree, env).ok).toBe(false)
    expect(pinRefs(repo)).toEqual([])

    // Pin two keys of one session, then drop them all at once.
    expect(pinCheckpointTree(repo, 'sess-v', 'turn-1', tree, env)).toEqual({ ok: true })
    expect(pinCheckpointTree(repo, 'sess-v', 'turn-2', tree, env)).toEqual({ ok: true })
    expect(pinRefs(repo).filter(line => line.includes('/checkpoints/sess-v/'))).toHaveLength(2)
    expect(unpinSessionCheckpointTrees(repo, 'sess-v', env)).toEqual({ ok: true })
    expect(pinRefs(repo).filter(line => line.includes('/checkpoints/sess-v/'))).toEqual([])

    // Availability: a real tree is available, a malformed id is not.
    expect(await ensureCheckpointTreeAvailable(repo, tree)).toEqual({ ok: true, available: true })
    const bad = await ensureCheckpointTreeAvailable(repo, 'nope')
    expect(bad.ok).toBe(false)
    expect(bad.available).toBe(false)
    expect(bad.error).toContain('not a git tree id')
  })

  it('gives each partial-restore recovery its own ref and retires only the tree it names (Round-3 R05)', () => {
    const repo = gitRepo()
    const first = git(repo, 'write-tree')
    writeFileSync(join(repo, 'b.txt'), 'other\n', 'utf8')
    git(repo, 'add', '-A')
    const second = git(repo, 'write-tree')
    expect(first).not.toBe(second)

    // Two partial restores of the same tree never share a reference, and neither can take
    // the temporary `restore-target` key a following `/rewind 0` claims and deletes.
    const one = pinRecoveryTree(repo, 'sess-r05', first)
    const two = pinRecoveryTree(repo, 'sess-r05', first)
    const elsewhere = pinRecoveryTree(repo, 'sess-r05', second)
    expect(one).toMatchObject({ ok: true })
    expect(two).toMatchObject({ ok: true })
    expect(one.key).not.toBe(two.key)
    expect(one.key?.startsWith('recovery-')).toBe(true)
    expect(elsewhere.ok).toBe(true)
    for (const pin of [one, two, elsewhere]) {
      expect(pin.ref).toBe(checkpointPinRef('sess-r05', pin.key as string))
      expect(readCheckpointPinTree(repo, 'sess-r05', pin.key as string)).toBe(pin === elsewhere ? second : first)
    }
    expect(readCheckpointPinTree(repo, 'sess-r05', 'recovery-missing')).toBeUndefined()
    expect(pinRecoveryTree(repo, 'sess-r05', 'not-a-tree').ok).toBe(false)

    // Listing reports every recovery ref of the session, and nothing of another session.
    expect(listRecoveryPins(repo, 'sess-r05').map(pin => pin.key).sort())
      .toEqual([one.key as string, two.key as string, elsewhere.key as string].sort())
    expect(listRecoveryPins(repo, 'sess-other')).toEqual([])

    // Resolving one tree retires exactly the refs that keep it reachable.
    expect(releaseRecoveryPinsForTree(repo, 'sess-r05', first).sort()).toEqual([one.key as string, two.key as string].sort())
    expect(listRecoveryPins(repo, 'sess-r05').map(pin => pin.key)).toEqual([elsewhere.key as string])
    expect(readCheckpointPinTree(repo, 'sess-r05', one.key as string)).toBeUndefined()
    expect(releaseRecoveryPinsForTree(repo, 'sess-r05', 'not-a-tree')).toEqual([])
    // The session's store going away clears whatever recovery refs are left.
    expect(unpinSessionCheckpointTrees(repo, 'sess-r05').ok).toBe(true)
    expect(listRecoveryPins(repo, 'sess-r05')).toEqual([])
  })
})

describe('restore writes only files that changed and prunes what it removes (v0.5.3 S03, S04)', () => {
  it('leaves a 0600 file untouched when its bytes already match the target tree (S03)', async () => {
    const repo = gitRepo()
    writeFileSync(join(repo, 'secret.key'), 'private key material\n', 'utf8')
    chmodSync(join(repo, 'secret.key'), 0o600)
    git(repo, 'add', 'secret.key')
    git(repo, 'commit', '-qm', 'add secret')
    const turn1 = await snapshotWorkingTree(repo)
    expect(turn1.ok).toBe(true)

    // The `/rewind 0` shape: snapshot the working tree, then restore the checkpoint's tree.
    const current = await snapshotWorkingTree(repo)
    expect(current.ok).toBe(true)
    const restored = await restoreGitTree(repo, turn1.tree as string, { currentTree: current.tree as string })
    expect(restored.ok).toBe(true)
    // Nothing differed from the tree, so nothing was checked out: `checkout-index -a -f`
    // used to rewrite the file and let git recreate it with the umask's `0644`.
    expect(restored.restored).toBe(0)
    expect(statSync(join(repo, 'secret.key')).mode & 0o777).toBe(0o600)
    expect(readFileSync(join(repo, 'secret.key'), 'utf8')).toBe('private key material\n')
  })

  it('keeps a restrictive mode when the content really changed (S03)', async () => {
    const repo = gitRepo()
    writeFileSync(join(repo, 'secret.key'), 'v1\n', 'utf8')
    chmodSync(join(repo, 'secret.key'), 0o600)
    const turn1 = await snapshotWorkingTree(repo)
    expect(turn1.ok).toBe(true)

    writeFileSync(join(repo, 'secret.key'), 'v2\n', 'utf8')
    chmodSync(join(repo, 'secret.key'), 0o600)
    const current = await snapshotWorkingTree(repo)
    expect(current.ok).toBe(true)

    const restored = await restoreGitTree(repo, turn1.tree as string, { currentTree: current.tree as string })
    expect(restored.ok).toBe(true)
    expect(restored.restored).toBe(1)
    expect(readFileSync(join(repo, 'secret.key'), 'utf8')).toBe('v1\n')
    // Git recreated the file; its owner-only bits survive the checkout.
    expect(statSync(join(repo, 'secret.key')).mode & 0o777).toBe(0o600)
  })

  it('follows the target tree executable bit while keeping owner-only bits (S03)', async () => {
    const repo = gitRepo()
    writeFileSync(join(repo, 'tool.sh'), '#!/bin/sh\necho v1\n', 'utf8')
    chmodSync(join(repo, 'tool.sh'), 0o755)
    git(repo, 'add', 'tool.sh')
    git(repo, 'commit', '-qm', 'add tool')
    const turn1 = await snapshotWorkingTree(repo)
    expect(turn1.ok).toBe(true)

    writeFileSync(join(repo, 'tool.sh'), '#!/bin/sh\necho v2\n', 'utf8')
    chmodSync(join(repo, 'tool.sh'), 0o600)
    const current = await snapshotWorkingTree(repo)
    expect(current.ok).toBe(true)

    const restored = await restoreGitTree(repo, turn1.tree as string, { currentTree: current.tree as string })
    expect(restored.ok).toBe(true)
    expect(restored.restored).toBe(1)
    // Owner-only bits are kept, and the tree's executable bit is applied on top (0700).
    const mode = statSync(join(repo, 'tool.sh')).mode & 0o777
    expect(mode & 0o111).toBe(0o100)
    expect(mode & 0o077).toBe(0)
  })

  it('restores a file in the repository line-ending configuration and leaves a matching one alone (S03)', async () => {
    const repo = gitRepo()
    git(repo, 'config', 'core.autocrlf', 'true')
    writeFileSync(join(repo, 'words.txt'), 'alpha\r\nbeta\r\n', 'utf8')
    const turn1 = await snapshotWorkingTree(repo)
    expect(turn1.ok).toBe(true)
    // The checkpoint stores the canonical (LF) form in its tree object: the capture's
    // `git add -A` cleans the worktree bytes, exactly like a commit would.
    const blob = execFileSync('git', ['-C', repo, 'cat-file', 'blob', `${turn1.tree as string}:words.txt`], { encoding: 'utf8' })
    expect(blob).toBe('alpha\nbeta\n')

    // A file already in the configured worktree form matches the tree, so nothing is
    // checked out and its bytes are not rewritten.
    const same = await snapshotWorkingTree(repo)
    expect(same.ok).toBe(true)
    const unchanged = await restoreGitTree(repo, turn1.tree as string, { currentTree: same.tree as string })
    expect(unchanged.ok).toBe(true)
    expect(unchanged.restored).toBe(0)

    // A later turn edits it; the rewind writes the blob back through the same conversion
    // `git checkout` applies, so the file returns as CRLF rather than as the raw LF blob.
    writeFileSync(join(repo, 'words.txt'), 'alpha\r\ngamma\r\n', 'utf8')
    const current = await snapshotWorkingTree(repo)
    expect(current.ok).toBe(true)
    const restored = await restoreGitTree(repo, turn1.tree as string, { currentTree: current.tree as string })
    expect(restored.ok).toBe(true)
    expect(restored.restored).toBe(1)
    expect(readFileSync(join(repo, 'words.txt'), 'utf8')).toBe('alpha\r\nbeta\r\n')
  })

  it('applies a `.gitattributes` eol rule on restore too (S03)', async () => {
    const repo = gitRepo()
    git(repo, 'config', 'core.autocrlf', 'false')
    writeFileSync(join(repo, '.gitattributes'), '*.txt text eol=crlf\n', 'utf8')
    writeFileSync(join(repo, 'a.txt'), 'one\r\ntwo\r\n', 'utf8')
    const turn1 = await snapshotWorkingTree(repo)
    expect(turn1.ok).toBe(true)

    writeFileSync(join(repo, 'a.txt'), 'one\r\nthree\r\n', 'utf8')
    const current = await snapshotWorkingTree(repo)
    expect(current.ok).toBe(true)
    const restored = await restoreGitTree(repo, turn1.tree as string, { currentTree: current.tree as string })
    expect(restored.ok).toBe(true)
    expect(restored.restored).toBe(1)
    expect(readFileSync(join(repo, 'a.txt'), 'utf8')).toBe('one\r\ntwo\r\n')
  })

  it('removes `..abc`, a dangling symlink, and prunes the directories it empties (S04)', async () => {
    const repo = gitRepo()
    writeFileSync(join(repo, 'a.txt'), 'after turn 1\n', 'utf8')
    const turn1 = await gitTreeSnapshot(repo)
    expect(turn1).toBeDefined()

    // A later turn creates a name that merely starts with two dots, a symlink whose target
    // is missing, and a file in a subdirectory.
    writeFileSync(join(repo, '..abc'), 'dots\n', 'utf8')
    symlinkSync('missing-target', join(repo, 'link'))
    mkdirSync(join(repo, 'sub'), { recursive: true })
    writeFileSync(join(repo, 'sub', 'a'), 'nested\n', 'utf8')
    const turn2 = await gitTreeSnapshot(repo)
    expect(turn2).toBeDefined()
    const listed = await gitTreePaths(repo, turn2 as string)
    expect(listed).toEqual(expect.arrayContaining(['..abc', 'link', 'sub/a']))

    const restored = await restoreGitTree(repo, turn1 as string, { currentTree: turn2 as string })
    expect(restored).toEqual({ ok: true, restored: 0, removed: 3 })
    expect(existsSync(join(repo, '..abc'))).toBe(false)
    expect(() => lstatSync(join(repo, 'link'))).toThrow()
    expect(existsSync(join(repo, 'sub', 'a'))).toBe(false)
    // The emptied directory is pruned too; the repository root itself stays.
    expect(existsSync(join(repo, 'sub'))).toBe(false)
    expect(existsSync(join(repo, 'a.txt'))).toBe(true)
  })

  it('reports a candidate that is a directory on disk instead of claiming success (S04)', async () => {
    const repo = gitRepo()
    writeFileSync(join(repo, 'a.txt'), 'after turn 1\n', 'utf8')
    const turn1 = await gitTreeSnapshot(repo)
    expect(turn1).toBeDefined()

    // A later turn: a regular file `blocked` that is a directory by the time of the restore.
    writeFileSync(join(repo, 'blocked'), 'was a file\n', 'utf8')
    const turn2 = await gitTreeSnapshot(repo)
    expect(turn2).toBeDefined()
    rmSync(join(repo, 'blocked'))
    mkdirSync(join(repo, 'blocked'))
    writeFileSync(join(repo, 'blocked', 'kept.txt'), 'untracked work\n', 'utf8')

    const restored = await restoreGitTree(repo, turn1 as string, { currentTree: turn2 as string })
    expect(restored.ok).toBe(false)
    expect(restored.error).toContain('could not remove')
    expect(restored.error).toContain('blocked')
    expect(restored.removed).toBe(0)
    // Nothing had been written when it failed, so the caller may roll the swap back whole.
    expect(restored.wroteFiles).toBeUndefined()
    // The directory standing in the file's place holds work no snapshot describes.
    expect(readFileSync(join(repo, 'blocked', 'kept.txt'), 'utf8')).toBe('untracked work\n')
  })

  it('reports a removal that already deleted a file as a partial restore (H01)', async () => {
    const repo = gitRepo()
    writeFileSync(join(repo, 'a.txt'), 'after turn 1\n', 'utf8')
    const turn1 = await gitTreeSnapshot(repo)
    expect(turn1).toBeDefined()

    // A later turn: one file that can be removed, and one that turns into a directory.
    writeFileSync(join(repo, 'gone.txt'), 'later turn\n', 'utf8')
    writeFileSync(join(repo, 'blocked'), 'was a file\n', 'utf8')
    const turn2 = await gitTreeSnapshot(repo)
    expect(turn2).toBeDefined()
    rmSync(join(repo, 'blocked'))
    mkdirSync(join(repo, 'blocked'))
    writeFileSync(join(repo, 'blocked', 'kept.txt'), 'untracked work\n', 'utf8')

    const restored = await restoreGitTree(repo, turn1 as string, { currentTree: turn2 as string })
    expect(restored.ok).toBe(false)
    expect(restored.removed).toBe(1)
    // The removal pass had already changed the working tree, so this is not a refusal the
    // caller can pretend wrote nothing (re-audit H01).
    expect(restored.wroteFiles).toBe(true)
    expect(existsSync(join(repo, 'gone.txt'))).toBe(false)
  })

  it('restoring a changed executable changes only the owner execute bit (M01)', async () => {
    const repo = gitRepo()
    writeFileSync(join(repo, 'tool.sh'), '#!/bin/sh\necho v1\n', 'utf8')
    chmodSync(join(repo, 'tool.sh'), 0o755)
    git(repo, 'add', 'tool.sh')
    git(repo, 'commit', '-qm', 'add tool')
    const turn1 = await snapshotWorkingTree(repo)
    expect(turn1.ok).toBe(true)

    // A group-readable executable (0750) and a group-readable non-executable (0640) are
    // both restored with the tree's owner execute bit and nothing else: git tracks the
    // owner's bit only, so the group and other classes stay as the file had them.
    writeFileSync(join(repo, 'tool.sh'), '#!/bin/sh\necho v2\n', 'utf8')
    chmodSync(join(repo, 'tool.sh'), 0o750)
    const current = await snapshotWorkingTree(repo)
    expect(current.ok).toBe(true)

    const restored = await restoreGitTree(repo, turn1.tree as string, { currentTree: current.tree as string })
    expect(restored.ok).toBe(true)
    const restoredMode = statSync(join(repo, 'tool.sh')).mode & 0o777
    // 0750, not the 0751 that copied the owner's bit onto every class.
    expect(restoredMode).toBe(0o750)

    // The same file restored while it was 0640 gains the owner's execute bit only: group
    // keeps read alone and other still has no access at all (0740, never 0751).
    chmodSync(join(repo, 'tool.sh'), 0o640)
    const current2 = await snapshotWorkingTree(repo)
    expect(current2.ok).toBe(true)
    const again = await restoreGitTree(repo, turn1.tree as string, { currentTree: current2.tree as string })
    expect(again.ok).toBe(true)
    expect(again.restored).toBe(1)
    const gradedMode = statSync(join(repo, 'tool.sh')).mode & 0o777
    expect(gradedMode).toBe(0o740)
    expect(gradedMode & 0o011).toBe(0)
  })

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
