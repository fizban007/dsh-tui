import { execFileSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  captureBaselineCheckpoint,
  captureTurnCheckpoint,
  checkpointsPath,
  gitTreePaths,
  gitTreeSnapshot,
  isGitWorkTree,
  loadCheckpoints,
  MAX_CHECKPOINTS_PER_SESSION,
  pruneCheckpoints,
  restoreGitTree,
  saveCheckpoint,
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

  it('skips cleanly outside a git work tree and writes no store', async () => {
    const dir = tempDir('dsh-tui-checkpoint-plain-')
    const { env } = stateEnv()
    const result = await captureTurnCheckpoint({ sessionId: 'session-plain', turn: 1, cwd: dir, env })
    expect(result.ok).toBe(false)
    expect(result.checkpoint).toBeUndefined()
    expect(result.error).toContain('not a git work tree')
    expect(existsSync(checkpointsPath('session-plain', env))).toBe(false)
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

  it('keeps the seq of a checkpoint already recorded for that turn', async () => {
    const repo = gitRepo()
    const { env } = stateEnv()
    await captureTurnCheckpoint({ sessionId: 's-seq', turn: 3, seq: 12, cwd: repo, env, now: () => 1 })
    // Re-opening the session refreshes the tree (the boundary before the next turn)
    // but must not lose the fork point the original capture knew.
    writeFileSync(join(repo, 'a.txt'), 'changed by hand\n', 'utf8')
    const baseline = await captureBaselineCheckpoint({ sessionId: 's-seq', turn: 3, cwd: repo, env, now: () => 2 })
    expect(baseline.ok).toBe(true)
    expect(baseline.checkpoint?.seq).toBe(12)
    const stored = loadCheckpoints('s-seq', env)
    expect(stored).toHaveLength(1)
    expect(stored[0]).toMatchObject({ turn: 3, seq: 12 })
    expect(git(repo, 'show', `${stored[0]?.tree ?? ''}:a.txt`).trim()).toBe('changed by hand')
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
    expect(restored).toEqual({ ok: true, restored: 3, removed: 1 })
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
