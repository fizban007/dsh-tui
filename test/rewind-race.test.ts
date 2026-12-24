import { describe, expect, it, vi } from 'vitest'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Connection } from '../src/dsh/connection.js'

/**
 * Audit S16: a `/rewind` issued while the `turn/end` checkpoint capture is still
 * running used to restore an older tree and then let the capture record the
 * *restored* files as the just-finished turn's checkpoint — the turn's own work
 * gone from disk and from the store.
 *
 * The capture is held open here by a stub, so the race is deterministic: the rewind
 * is started while `captureTurnCheckpoint` is blocked, then the capture is released.
 */
const gate = vi.hoisted(() => ({
  held: false,
  release: () => {},
  entered: Promise.resolve(),
  markEntered: () => {},
}))

vi.mock('../src/state/checkpoints.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/state/checkpoints.js')>()
  return {
    ...actual,
    captureTurnCheckpoint: async (input: Parameters<typeof actual.captureTurnCheckpoint>[0]) => {
      if (gate.held) {
        gate.markEntered()
        await new Promise<void>((resolve) => { gate.release = resolve })
      }
      return await actual.captureTurnCheckpoint(input)
    },
  }
})

const { SessionController } = await import('../src/ui/controller.js')
const { loadCheckpoints } = await import('../src/state/checkpoints.js')

function fakeConnection(handlers: Record<string, (params: any) => unknown> = {}): {
  connection: Connection
  notify: (method: string, params: unknown) => void
  calls: Array<[string, unknown]>
} {
  let onNotification: (method: string, params: unknown) => void = () => {}
  const calls: Array<[string, unknown]> = []
  const connection = {
    target: { name: 'flare', profile: 'flare', cwd: '/tmp', dshHome: '/tmp/.dsh', patches: [], env: {} },
    route: { provider: 'flare', model: 'local-model' },
    capabilities: {
      dshTui: {
        version: 1,
        methods: ['session/cancel', 'session/close', 'session/set-config', 'session/history', 'session/fork'],
      },
    },
    serverInfo: { name: 'deepseek-harness-sdk-runtime', version: '9.9.9' },
    overlaySummary: { disabled: [], inserted: [], overridden: [], ignoredOverrides: [] },
    stderrLines: [],
    diagnostics: () => [],
    close: async () => { /* nothing to shut down */ },
    onExit() { /* no child in a fake */ },
    client: {
      onNotification(handler: (method: string, params: unknown) => void) { onNotification = handler },
      onRequest() { /* no server requests in these tests */ },
      request(method: string, params: unknown) {
        calls.push([method, params])
        const handler = handlers[method]
        return Promise.resolve(handler === undefined ? {} : handler(params))
      },
    },
  } as unknown as Connection
  return { connection, notify: (method, params) => onNotification(method, params), calls }
}

interface Harness {
  controller: InstanceType<typeof SessionController>
  repo: string
  parent: string
  notify: (method: string, params: unknown) => void
  calls: Array<[string, unknown]>
  cleanup: () => void
}

/** A temp repo (a.txt 'one' committed) plus a controller on it. */
function harness(handlers: Record<string, (params: any) => unknown> = {}): Harness {
  const repo = mkdtempSync(join(tmpdir(), 'dsh-tui-rewind-race-'))
  const state = mkdtempSync(join(tmpdir(), 'dsh-tui-rewind-race-state-'))
  const previousState = process.env.XDG_STATE_HOME
  execFileSync('git', ['-C', repo, 'init', '-q'])
  execFileSync('git', ['-C', repo, 'config', 'user.email', 'test@example.invalid'])
  execFileSync('git', ['-C', repo, 'config', 'user.name', 'Test'])
  writeFileSync(join(repo, 'a.txt'), 'one\n', 'utf8')
  execFileSync('git', ['-C', repo, 'add', '-A'])
  execFileSync('git', ['-C', repo, 'commit', '-qm', 'init'])
  process.env.XDG_STATE_HOME = join(state, 'state')
  const { connection, notify, calls } = fakeConnection(handlers)
  ;(connection.target as unknown as { cwd: string }).cwd = repo
  const controller = new SessionController(connection)
  return {
    controller,
    repo,
    parent: controller.getSnapshot().sessionId,
    notify,
    calls,
    cleanup: () => {
      if (previousState === undefined) delete process.env.XDG_STATE_HOME
      else process.env.XDG_STATE_HOME = previousState
      rmSync(repo, { recursive: true, force: true })
      rmSync(state, { recursive: true, force: true })
    },
  }
}

async function waitFor(check: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 15_000
  while (Date.now() < deadline) {
    if (check()) return
    await new Promise(resolve => { setTimeout(resolve, 20) })
  }
  throw new Error(`timed out waiting for ${what}`)
}

function git(repo: string, ...args: string[]): string {
  return execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' }).trim()
}

/** Hold the capture and hand back a way to release it once it is entered. */
function holdNextCapture(): { entered: Promise<void>; release: () => void } {
  gate.held = true
  const entered = new Promise<void>((resolve) => { gate.markEntered = resolve })
  return { entered, release: () => { gate.held = false; gate.release() } }
}

describe('rewind and the in-flight turn-end capture (audit S16)', () => {
  it('/rewind 0 waits for the capture instead of restoring the previous turn', async () => {
    const { controller, repo, parent, notify, cleanup } = harness()
    try {
      // Turn 1: a.txt 'two'. No gate yet, so the capture lands normally.
      gate.held = false
      writeFileSync(join(repo, 'a.txt'), 'two\n', 'utf8')
      notify('session.event', { sessionId: parent, event: { type: 'turn/end', seq: 4, data: { reason: { kind: 'completed' } } } })
      await waitFor(() => loadCheckpoints(parent).length === 1, 'turn 1 checkpoint')

      // Turn 2: a.txt 'three' plus c.txt — and its capture is held open.
      const held = holdNextCapture()
      writeFileSync(join(repo, 'a.txt'), 'three\n', 'utf8')
      writeFileSync(join(repo, 'c.txt'), 'made in turn 2\n', 'utf8')
      notify('session.event', { sessionId: parent, event: { type: 'turn/end', seq: 9, data: { reason: { kind: 'completed' } } } })
      await held.entered

      // `/rewind 0` issued while turn 2's capture is still running.
      let settled = false
      const rewind = controller.rewindSession(0).then((info) => { settled = true; return info })
      await new Promise(resolve => { setTimeout(resolve, 60) })
      // It has not chosen a checkpoint yet: it is waiting for the capture.
      expect(settled).toBe(false)
      expect(loadCheckpoints(parent).map(entry => entry.turn)).toEqual([1])

      held.release()
      const info = await rewind
      expect(info).toMatchObject({ turnsBack: 0, treeRestored: true, turn: 2 })

      // Turn 2's own state is what came back — not turn 1's, which is what a rewind
      // that had raced the capture would have restored.
      expect(readFileSync(join(repo, 'a.txt'), 'utf8')).toBe('three\n')
      expect(readFileSync(join(repo, 'c.txt'), 'utf8')).toBe('made in turn 2\n')
      const turn2 = loadCheckpoints(parent).find(entry => entry.turn === 2)
      expect(turn2).toBeDefined()
      expect(git(repo, 'show', `${turn2?.tree ?? ''}:a.txt`)).toBe('three')
      expect(git(repo, 'show', `${turn2?.tree ?? ''}:c.txt`)).toBe('made in turn 2')
    } finally {
      gate.held = false
      cleanup()
    }
  })

  it('/rewind 1 waits for the capture, so the turn it leaves keeps its own tree', async () => {
    const childLog = [
      { type: 'turn/start', time: 1000, data: { turn: 1 } },
      { type: 'user/message', time: 1001, data: { content: [{ type: 'text', text: 'first' }], source: { kind: 'user' } } },
      { type: 'turn/end', seq: 4, time: 1500, data: { reason: { kind: 'completed' } } },
    ]
    const { controller, repo, parent, notify, calls, cleanup } = harness({
      'session/fork': (params: any) => ({ sessionId: 'child-race', at: params.at }),
      'session/history': () => ({ sessionId: 'child-race', header: { cwd: repo }, total: childLog.length, events: childLog, nextCursor: null }),
      'session/working-directory/get': () => ({ cwd: repo }),
      'session/close': () => ({ closed: true }),
      'session/set-config': () => ({ selection: { provider: 'flare', model: 'local-model' } }),
    })
    try {
      gate.held = false
      writeFileSync(join(repo, 'a.txt'), 'two\n', 'utf8')
      notify('session.event', { sessionId: parent, event: { type: 'turn/end', seq: 4, data: { reason: { kind: 'completed' } } } })
      await waitFor(() => loadCheckpoints(parent).length === 1, 'turn 1 checkpoint')

      const held = holdNextCapture()
      writeFileSync(join(repo, 'a.txt'), 'three\n', 'utf8')
      writeFileSync(join(repo, 'c.txt'), 'made in turn 2\n', 'utf8')
      notify('session.event', { sessionId: parent, event: { type: 'turn/end', seq: 9, data: { reason: { kind: 'completed' } } } })
      await held.entered

      const rewind = controller.rewindSession(1)
      await new Promise(resolve => { setTimeout(resolve, 60) })
      expect(calls.some(call => call[0] === 'session/fork')).toBe(false)

      held.release()
      const info = await rewind
      expect(info).toMatchObject({ sessionId: 'child-race', turn: 1, turnsBack: 1, treeRestored: true })
      // The working tree is back to turn 1 …
      expect(readFileSync(join(repo, 'a.txt'), 'utf8')).toBe('two\n')
      expect(existsSync(join(repo, 'c.txt'))).toBe(false)
      // … and the parent's turn-2 checkpoint holds turn 2's real tree (a.txt 'three'
      // plus c.txt), not the restored one the racing capture would have recorded.
      const turn2 = loadCheckpoints(parent).find(entry => entry.turn === 2)
      expect(turn2).toBeDefined()
      expect(git(repo, 'show', `${turn2?.tree ?? ''}:a.txt`)).toBe('three')
      expect(git(repo, 'show', `${turn2?.tree ?? ''}:c.txt`)).toBe('made in turn 2')
    } finally {
      gate.held = false
      cleanup()
    }
  })
})
