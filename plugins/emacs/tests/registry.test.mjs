import assert from 'node:assert/strict'
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { join } from 'node:path'
import { afterEach, describe, it } from 'node:test'
import {
  buildMetadata,
  canonicalCwd,
  createInstanceKey,
  cwdFromContext,
  ensureRuntimeDir,
  instancePaths,
  pidAlive,
  pruneStaleInstances,
  removeInstanceFiles,
  resolveRuntimeDir,
  writeMetadataAtomic,
} from '../src/registry.js'
import { makeTempDir, removeTempDir, sleep } from './helpers.mjs'

const roots = []
function makeRoot() {
  const dir = makeTempDir('dsh-emacs-registry-')
  roots.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of roots.splice(0)) removeTempDir(dir)
})

async function deadPid() {
  const result = spawnSync(process.execPath, ['-e', ''], { encoding: 'utf8' })
  assert.equal(result.status, 0)
  const pid = result.pid
  assert.ok(Number.isInteger(pid) && pid > 0)
  const start = Date.now()
  while (Date.now() - start < 2000) {
    try {
      process.kill(pid, 0)
      await sleep(10)
    } catch (error) {
      if (error.code === 'ESRCH') return pid
      throw error
    }
  }
  throw new Error('child pid did not become dead')
}

describe('runtime directory resolution and permissions', () => {
  it('prefers config.runtimeDir, then env, then XDG_RUNTIME_DIR, then tmpdir', () => {
    const scratch = '/scratch-root'
    assert.equal(
      resolveRuntimeDir({ runtimeDir: '/config/run' }, { DSH_EMACS_RUNTIME_DIR: '/env/run', XDG_RUNTIME_DIR: '/xdg' }, scratch),
      '/config/run',
    )
    assert.equal(
      resolveRuntimeDir({}, { DSH_EMACS_RUNTIME_DIR: '/env/run', XDG_RUNTIME_DIR: '/xdg' }, scratch),
      '/env/run',
    )
    assert.equal(
      resolveRuntimeDir({}, { DSH_EMACS_RUNTIME_DIR: '', XDG_RUNTIME_DIR: '/xdg' }, scratch),
      '/xdg/dsh-emacs',
    )
    const fallback = resolveRuntimeDir({ runtimeDir: '', DSH_EMACS_RUNTIME_DIR: '' }, { XDG_RUNTIME_DIR: '' }, scratch)
    const uid = typeof process.getuid === 'function' ? process.getuid() : 'unknown'
    assert.equal(fallback, join(scratch, `dsh-emacs-${uid}`))
  })

  it('creates the runtime directory as 0700 and tightens permissive modes', () => {
    const root = makeRoot()
    const dir = join(root, 'nested', 'runtime')
    ensureRuntimeDir(dir)
    const stat = lstatSync(dir)
    assert.ok(stat.isDirectory())
    assert.equal(stat.mode & 0o777, 0o700)

    const loose = join(root, 'loose')
    mkdirSync(loose, { mode: 0o755 })
    chmodSync(loose, 0o755)
    ensureRuntimeDir(loose)
    assert.equal(lstatSync(loose).mode & 0o777, 0o700)
  })

  it('fails closed on a symlink runtime directory and on foreign ownership', () => {
    const root = makeRoot()
    const real = join(root, 'real')
    mkdirSync(real)
    const link = join(root, 'link')
    symlinkSync(real, link, 'dir')
    assert.throws(() => ensureRuntimeDir(link), /symlink/)

    const dangling = join(root, 'dangling')
    symlinkSync(join(root, 'missing'), dangling, 'dir')
    assert.throws(() => ensureRuntimeDir(dangling), /symlink/)

    if (typeof process.getuid === 'function') {
      const owned = join(root, 'owned')
      mkdirSync(owned)
      const foreignUid = process.getuid() + 1
      assert.throws(() => ensureRuntimeDir(owned, { uid: foreignUid }), /owned by uid/)
    }
  })
})

describe('instance metadata and sidecars', () => {
  it('builds collision-scoped keys, paths and metadata', () => {
    assert.equal(createInstanceKey(123, 456, 'abcdef'), '123-abcdef')
    assert.equal(createInstanceKey(undefined, 456, 'ABCDEF'), '456-abcdef')
    assert.match(createInstanceKey(undefined, undefined), /^\d+-[0-9a-f]{6}$/)
    const paths = instancePaths('/run/user/1/dsh-emacs', '456-abcdef')
    assert.equal(paths.socketPath, '/run/user/1/dsh-emacs/456-abcdef.sock')
    assert.equal(paths.metaPath, '/run/user/1/dsh-emacs/456-abcdef.json')

    const withoutTty = buildMetadata({
      socketPath: paths.socketPath,
      clientInfo: { pid: 123, profile: 'dsh-tui' },
      dshPid: 456,
      cwd: '/canonical/work',
      startedAt: '2026-12-27T12:00:00.000Z',
    })
    assert.deepEqual(withoutTty, {
      version: 1,
      socket: paths.socketPath,
      pid: 123,
      dshPid: 456,
      profile: 'dsh-tui',
      cwd: '/canonical/work',
      startedAt: '2026-12-27T12:00:00.000Z',
    })
    assert.equal(Object.hasOwn(withoutTty, 'tty'), false)

    const withTty = buildMetadata({
      socketPath: paths.socketPath,
      clientInfo: { pid: 123, profile: 'dsh-tui', tty: '/dev/pts/3' },
      dshPid: 456,
      cwd: '/canonical/work',
    })
    assert.equal(withTty.tty, '/dev/pts/3')
    assert.match(withTty.startedAt, /^\d{4}-\d{2}-\d{2}T/)

    const fallbackPid = buildMetadata({
      socketPath: paths.socketPath,
      clientInfo: { profile: 'dsh-tui' },
      dshPid: 456,
      cwd: '/canonical/work',
    })
    assert.equal(fallbackPid.pid, 456)
  })

  it('writes the metadata sidecar atomically with mode 0600', () => {
    const root = makeRoot()
    const metaPath = join(root, 'instance.json')
    const metadata = { version: 1, socket: join(root, 'instance.sock'), pid: 1, dshPid: 2, cwd: root }
    writeMetadataAtomic(metaPath, metadata)
    assert.equal(statSync(metaPath).mode & 0o777, 0o600)
    assert.deepEqual(JSON.parse(readFileSync(metaPath, 'utf8')), metadata)
    assert.deepEqual(readdirSync(root), ['instance.json'])

    const updated = { ...metadata, pid: 3 }
    writeMetadataAtomic(metaPath, updated)
    assert.deepEqual(JSON.parse(readFileSync(metaPath, 'utf8')), updated)
    assert.deepEqual(readdirSync(root), ['instance.json'])
  })

  it('resolves the canonical cwd from ctx.workingDirectory or process.cwd()', () => {
    const root = makeRoot()
    const real = join(root, 'real-work')
    mkdirSync(real)
    const link = join(root, 'work-link')
    symlinkSync(real, link, 'dir')
    assert.equal(canonicalCwd(link), canonicalCwd(real))
    assert.equal(cwdFromContext({ workingDirectory: { defaultDirectory: link } }), canonicalCwd(real))
    assert.equal(cwdFromContext({ get: (name) => (name === 'workingDirectory' ? { defaultDirectory: link } : undefined) }), canonicalCwd(real))
    assert.equal(cwdFromContext({}), canonicalCwd(process.cwd()))
  })

  it('prunes dead sidecars but preserves live processes, invalid JSON and outside sockets', async () => {
    const root = makeRoot()
    const dead = await deadPid()
    assert.equal(pidAlive(dead), false)
    assert.equal(pidAlive(process.pid), true)

    // Dead primary owner with its socket inside the runtime directory.
    const deadMeta = join(root, 'dead-aaaaaa.json')
    const deadSock = join(root, 'dead-aaaaaa.sock')
    writeFileSync(deadMeta, JSON.stringify({ version: 1, socket: deadSock, pid: 1, dshPid: dead }))
    writeFileSync(deadSock, '')

    // Dead fallback owner (dshPid absent -> pid).
    const legacyMeta = join(root, 'legacy-bbbbbb.json')
    const legacySock = join(root, 'legacy-bbbbbb.sock')
    writeFileSync(legacyMeta, JSON.stringify({ version: 1, socket: legacySock, pid: dead }))
    writeFileSync(legacySock, '')

    // Live owner: both files must survive.
    const liveMeta = join(root, 'live-cccccc.json')
    const liveSock = join(root, 'live-cccccc.sock')
    writeFileSync(liveMeta, JSON.stringify({ version: 1, socket: liveSock, pid: process.pid, dshPid: process.pid }))
    writeFileSync(liveSock, '')

    // A dead metadata file pointing outside the runtime directory must not unlink its target.
    const outsideTarget = join(makeRoot(), 'outside.sock')
    writeFileSync(outsideTarget, 'outside')
    const outsideMeta = join(root, 'outside-dddddd.json')
    const insideSock = join(root, 'outside-dddddd.sock')
    writeFileSync(outsideMeta, JSON.stringify({ version: 1, socket: outsideTarget, dshPid: dead }))
    writeFileSync(insideSock, '')

    const brokenMeta = join(root, 'broken.json')
    writeFileSync(brokenMeta, '{not json')

    const removed = pruneStaleInstances(root)
    assert.equal(removed.length, 3)
    assert.equal(existsSync(deadMeta), false)
    assert.equal(existsSync(deadSock), false)
    assert.equal(existsSync(legacyMeta), false)
    assert.equal(existsSync(legacySock), false)
    assert.equal(existsSync(outsideMeta), false)
    assert.equal(existsSync(insideSock), false)
    assert.equal(existsSync(outsideTarget), true)
    assert.equal(existsSync(liveMeta), true)
    assert.equal(existsSync(liveSock), true)
    assert.equal(existsSync(brokenMeta), true)

    // isAlive is injectable; a true/EPERM-style result keeps everything.
    const kept = pruneStaleInstances(root, { isAlive: () => true })
    assert.deepEqual(kept, [])
    assert.equal(existsSync(liveMeta), true)
  })

  it('removes both files idempotently', () => {
    const root = makeRoot()
    const socketPath = join(root, 'id-abcdef.sock')
    const metaPath = join(root, 'id-abcdef.json')
    writeFileSync(socketPath, '')
    writeFileSync(metaPath, '{}')
    const removed = removeInstanceFiles(socketPath, metaPath)
    assert.equal(removed.length, 2)
    assert.equal(existsSync(socketPath), false)
    assert.equal(existsSync(metaPath), false)
    assert.deepEqual(removeInstanceFiles(socketPath, metaPath), [])
  })
})
