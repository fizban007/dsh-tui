import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, it } from 'node:test'
import { apply } from '../index.js'
import { connectClient, fakeTuiControl, makeTempDir, removeTempDir, sleep, waitFor } from './helpers.mjs'

const roots = []
const clients = []

function makeRoot() {
  const dir = makeTempDir('dsh-emacs-index-')
  roots.push(dir)
  return dir
}

afterEach(() => {
  for (const client of clients.splice(0)) client.close()
  for (const dir of roots.splice(0)) removeTempDir(dir)
})

function createFakeCordis({ workDir, injectThrows = false } = {}) {
  const warnings = []
  let injectArgs
  let cleanup
  const logger = { warn(message) { warnings.push(String(message)) } }
  const workingDirectory = { defaultDirectory: workDir }
  const ctx = {
    logger,
    workingDirectory,
    get(name) {
      if (name === 'workingDirectory') return workingDirectory
      return undefined
    },
    inject(deps, callback) {
      if (injectThrows) throw new Error('inject failed')
      injectArgs = { deps, callback }
      return () => {}
    },
  }

  return {
    ctx,
    warnings,
    get injectArgs() { return injectArgs },
    provide(tuiControl) {
      assert.ok(injectArgs, 'apply must call ctx.inject')
      const subCtx = {
        tuiControl,
        logger,
        workingDirectory,
        get(name) {
          if (name === 'tuiControl') return tuiControl
          if (name === 'workingDirectory') return workingDirectory
          return undefined
        },
        effect(factory, label) {
          assert.equal(label, 'emacs-tui-bridge')
          const disposer = factory()
          cleanup = disposer
          return disposer
        },
      }
      injectArgs.callback(subCtx)
    },
    async retract() {
      const disposer = cleanup
      cleanup = undefined
      if (typeof disposer === 'function') await disposer()
    },
  }
}

async function deadPid() {
  const result = spawnSync(process.execPath, ['-e', ''], { encoding: 'utf8' })
  assert.equal(result.status, 0)
  const pid = result.pid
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

describe('emacs bundle apply lifecycle', () => {
  it('stays dormant without tuiControl and creates no runtime directory', () => {
    const root = makeRoot()
    const runtimeDir = join(root, 'runtime')
    const workDir = join(root, 'work')
    mkdirSync(workDir)
    const fake = createFakeCordis({ workDir })
    apply(fake.ctx, { runtimeDir })
    assert.deepEqual(fake.injectArgs.deps, ['tuiControl'])
    assert.equal(typeof fake.injectArgs.callback, 'function')
    assert.equal(existsSync(runtimeDir), false)
    assert.deepEqual(fake.warnings, [])
  })

  it('starts on tuiControl provision, writes private files and tears down on retraction', async () => {
    const root = makeRoot()
    const runtimeDir = join(root, 'runtime')
    const realWork = join(root, 'real-work')
    mkdirSync(realWork)
    const workLink = join(root, 'work-link')
    symlinkSync(realWork, workLink, 'dir')
    const fake = createFakeCordis({ workDir: workLink })
    const { control } = fakeTuiControl({
      async status() {
        return {
          ok: true,
          state: 'idle',
          busy: false,
          sessionId: 'session-9',
          title: 'Index lifecycle',
          cwd: workLink,
          profile: 'dsh-tui',
          draftLength: 2,
        }
      },
      async insert(request) {
        return {
          ok: true,
          applied: 'inserted',
          submitted: request.submit === true,
          queued: false,
          draftLength: request.text.length,
        }
      },
    })
    control.clientInfo = { pid: 555, profile: 'dsh-tui', tty: '/dev/pts/4' }
    apply(fake.ctx, { runtimeDir })
    fake.provide(control)

    const metaPath = await waitFor(() => {
      if (!existsSync(runtimeDir)) return undefined
      const names = readdirSync(runtimeDir).filter(name => name.endsWith('.json'))
      return names.length === 1 ? join(runtimeDir, names[0]) : undefined
    }, 'metadata sidecar')
    const key = metaPath.slice(runtimeDir.length + 1, -'.json'.length)
    assert.match(key, /^555-[0-9a-f]{6}$/)

    const socketPath = join(runtimeDir, `${key}.sock`)
    const metadata = JSON.parse(readFileSync(metaPath, 'utf8'))
    assert.deepEqual(metadata, {
      version: 1,
      socket: socketPath,
      pid: 555,
      dshPid: process.pid,
      profile: 'dsh-tui',
      cwd: realWork,
      tty: '/dev/pts/4',
      startedAt: metadata.startedAt,
    })
    assert.match(metadata.startedAt, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/)
    assert.equal(lstatSync(runtimeDir).mode & 0o777, 0o700)
    assert.equal(statSync(socketPath).mode & 0o777, 0o600)
    assert.equal(statSync(metaPath).mode & 0o777, 0o600)
    assert.equal(readdirSync(runtimeDir).filter(name => name.endsWith('.tmp')).length, 0)
    assert.deepEqual(fake.warnings, [])

    const client = await connectClient(socketPath)
    clients.push(client)
    client.sendJson({ id: 'c1', op: 'status' })
    assert.deepEqual(await client.nextLine(), {
      ok: true,
      version: 1,
      pid: 555,
      dshPid: process.pid,
      tty: '/dev/pts/4',
      profile: 'dsh-tui',
      cwd: realWork,
      sessionId: 'session-9',
      title: 'Index lifecycle',
      state: 'idle',
      busy: false,
      blocker: null,
      draftLength: 2,
      id: 'c1',
    })
    client.sendJson({ id: 'c2', op: 'insert', text: 'hello', submit: false })
    assert.deepEqual(await client.nextLine(), {
      ok: true,
      applied: 'inserted',
      submitted: false,
      queued: false,
      draftLength: 5,
      id: 'c2',
    })
    client.close()

    await fake.retract()
    assert.equal(existsSync(socketPath), false)
    assert.equal(existsSync(metaPath), false)
    assert.deepEqual(readdirSync(runtimeDir), [])
    await assert.rejects(async () => {
      const late = await connectClient(socketPath)
      late.close()
    })
    await fake.retract()
    assert.deepEqual(fake.warnings, [])
  })

  it('waits out an in-flight startup before completing cleanup', async () => {
    const root = makeRoot()
    const runtimeDir = join(root, 'runtime')
    const workDir = join(root, 'work')
    mkdirSync(workDir)
    const fake = createFakeCordis({ workDir })
    const { control } = fakeTuiControl()
    control.clientInfo = { pid: 777, profile: 'dsh-tui' }
    apply(fake.ctx, { runtimeDir })
    fake.provide(control)
    await fake.retract()
    if (existsSync(runtimeDir)) assert.deepEqual(readdirSync(runtimeDir), [])
  })

  it('prunes stale sidecars on start while preserving live ones', async () => {
    const root = makeRoot()
    const runtimeDir = join(root, 'runtime')
    const workDir = join(root, 'work')
    mkdirSync(workDir)
    mkdirSync(runtimeDir)
    const dead = await deadPid()
    const deadMeta = join(runtimeDir, '999-dead00.json')
    const deadSock = join(runtimeDir, '999-dead00.sock')
    writeFileSync(deadMeta, JSON.stringify({ version: 1, socket: deadSock, pid: 999, dshPid: dead }))
    writeFileSync(deadSock, '')
    const liveMeta = join(runtimeDir, '888-live00.json')
    const liveSock = join(runtimeDir, '888-live00.sock')
    writeFileSync(liveMeta, JSON.stringify({ version: 1, socket: liveSock, pid: 888, dshPid: process.pid }))
    writeFileSync(liveSock, '')

    const fake = createFakeCordis({ workDir })
    const { control } = fakeTuiControl()
    control.clientInfo = { pid: 666, profile: 'dsh-tui' }
    apply(fake.ctx, { runtimeDir })
    fake.provide(control)
    await waitFor(
      () => readdirSync(runtimeDir).some(name => name.startsWith('666-') && name.endsWith('.json')),
      'new metadata sidecar',
    )
    assert.equal(existsSync(deadMeta), false)
    assert.equal(existsSync(deadSock), false)
    assert.equal(existsSync(liveMeta), true)
    assert.equal(existsSync(liveSock), true)

    await fake.retract()
    assert.equal(existsSync(liveMeta), true)
    assert.equal(existsSync(liveSock), true)
    assert.equal(readdirSync(runtimeDir).filter(name => name.startsWith('666-')).length, 0)
  })

  it('fails closed without throwing when the runtime directory is a symlink', async () => {
    const root = makeRoot()
    const realDir = join(root, 'real-runtime')
    mkdirSync(realDir)
    const linkDir = join(root, 'link-runtime')
    symlinkSync(realDir, linkDir, 'dir')
    const workDir = join(root, 'work')
    mkdirSync(workDir)
    const fake = createFakeCordis({ workDir })
    const { control } = fakeTuiControl()
    apply(fake.ctx, { runtimeDir: linkDir })
    assert.doesNotThrow(() => fake.provide(control))
    await waitFor(() => fake.warnings.length > 0, 'startup warning')
    assert.match(fake.warnings.join('\n'), /failing closed/)
    assert.deepEqual(readdirSync(realDir), [])
    await fake.retract()
  })

  it('never throws synchronously when ctx.inject itself fails', () => {
    const root = makeRoot()
    const workDir = join(root, 'work')
    mkdirSync(workDir)
    const fake = createFakeCordis({ workDir, injectThrows: true })
    assert.doesNotThrow(() => apply(fake.ctx, { runtimeDir: join(root, 'runtime') }))
    assert.equal(fake.warnings.length, 1)
    assert.match(fake.warnings[0], /could not register tuiControl consumer/)
  })
})
