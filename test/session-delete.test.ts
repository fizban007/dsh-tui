import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { deleteStoredSession } from '../src/bridge/sessions.js'
import { SessionController } from '../src/ui/controller.js'
import { checkpointMetaPath, checkpointsPath, removeSessionCheckpoints } from '../src/state/checkpoints.js'
import { makeFakeConnection } from './support/fixtures.js'

describe('bridge session/delete', () => {
  it('validates sessionId and requires a deletion service', async () => {
    await expect(deleteStoredSession({ sessionId: '   ' })).rejects.toThrow(/sessionId must be a non-empty string/)
    await expect(deleteStoredSession({ sessionId: 42 })).rejects.toThrow(/sessionId must be a non-empty string/)
    await expect(deleteStoredSession({ sessionId: 's1' }))
      .rejects.toThrow(/needs the workspaceRegistry or sessionPersistence deletion service/)
  })

  it('refuses to delete a live/open session before calling any deletion service', async () => {
    let workspaceCalls = 0
    let persistenceCalls = 0
    await expect(deleteStoredSession({
      sessionId: 'live-session',
      isLive: id => id === 'live-session',
      workspaceRegistry: { deleteSession: async () => { workspaceCalls += 1; return ['live-session'] } },
      sessionPersistence: { reserveDeletion: async () => { persistenceCalls += 1; return { delete: async () => {} } } },
    })).rejects.toThrow(/live\/open/)
    expect(workspaceCalls).toBe(0)
    expect(persistenceCalls).toBe(0)
  })

  it('prefers workspaceRegistry.deleteSession and reports descendants root-first', async () => {
    const calls: unknown[] = []
    const deleted: string[][] = []
    const result = await deleteStoredSession({
      sessionId: ' root ',
      workspaceRegistry: {
        deleteSession: async (id: string) => {
          calls.push(['workspace', id])
          return ['root', 'subagent-child']
        },
      },
      sessionPersistence: {
        capabilities: () => ({ delete: true }),
        reserveDeletion: async () => {
          calls.push(['persistence'])
          return { delete: async () => {} }
        },
      },
      onDeleted: ids => { deleted.push([...ids]) },
    })
    expect(calls).toEqual([['workspace', 'root']])
    expect(result).toEqual({ deleted: true, sessionId: 'root', deletedSessionIds: ['root', 'subagent-child'] })
    expect(deleted).toEqual([['root', 'subagent-child']])
    // A workspace registry returning no usable ids still reports the requested root.
    const fallback = await deleteStoredSession({
      sessionId: 'root',
      workspaceRegistry: { deleteSession: async () => undefined },
    })
    expect(fallback.deletedSessionIds).toEqual(['root'])
  })

  it('falls back to sessionPersistence.reserveDeletion and releases on failure', async () => {
    const calls: string[] = []
    const result = await deleteStoredSession({
      sessionId: 'stored',
      sessionPersistence: {
        capabilities: () => ({ delete: true }),
        reserveDeletion: async (id: string) => {
          calls.push(`reserve:${id}`)
          return {
            delete: async () => { calls.push('delete') },
            release: async () => { calls.push('release') },
          }
        },
      },
    })
    expect(result).toEqual({ deleted: true, sessionId: 'stored', deletedSessionIds: ['stored'] })
    expect(calls).toEqual(['reserve:stored', 'delete'])

    const failedCalls: string[] = []
    await expect(deleteStoredSession({
      sessionId: 'stored',
      sessionPersistence: {
        capabilities: () => ({ delete: true }),
        reserveDeletion: async () => ({
          delete: async () => { failedCalls.push('delete'); throw new Error('disk busy') },
          release: async () => { failedCalls.push('release') },
        }),
      },
    })).rejects.toThrow('disk busy')
    expect(failedCalls).toEqual(['delete', 'release'])
  })

  it('refuses an unknown session before taking a deletion reservation', async () => {
    let reserved = 0
    await expect(deleteStoredSession({
      sessionId: 'missing-session',
      sessionPersistence: {
        capabilities: () => ({ delete: true }),
        stat: async () => undefined,
        reserveDeletion: async () => { reserved += 1; return { delete: async () => {} } },
      },
    })).rejects.toThrow(/no such stored session/)
    expect(reserved).toBe(0)
    const found = await deleteStoredSession({
      sessionId: 'present-session',
      sessionPersistence: {
        capabilities: () => ({ delete: true }),
        stat: async () => ({ header: { id: 'present-session' } }),
        reserveDeletion: async () => ({ delete: async () => {} }),
      },
    })
    expect(found.deletedSessionIds).toEqual(['present-session'])
  })

  it('rejects SQLite-style persistence and malformed reservations', async () => {
    let reserved = 0
    await expect(deleteStoredSession({
      sessionId: 'stored',
      sessionPersistence: {
        capabilities: () => ({ delete: false }),
        reserveDeletion: async () => { reserved += 1; return { delete: async () => {} } },
      },
    })).rejects.toThrow(/persistence backend that supports deletion/)
    expect(reserved).toBe(0)
    // Workspace registry on SQLite persistence is refused before calling DSH.
    let workspaceCalls = 0
    await expect(deleteStoredSession({
      sessionId: 'stored',
      workspaceRegistry: { deleteSession: async () => { workspaceCalls += 1; return ['stored'] } },
      sessionPersistence: { capabilities: () => ({ delete: false }), reserveDeletion: async () => ({ delete: async () => {} }) },
    })).rejects.toThrow(/persistence backend that supports deletion/)
    expect(workspaceCalls).toBe(0)
    await expect(deleteStoredSession({
      sessionId: 'stored',
      sessionPersistence: { capabilities: () => ({ delete: true }), reserveDeletion: async () => ({}) },
    })).rejects.toThrow(/no deletion reservation/)
  })
})

describe('controller deleteSession and checkpoint cleanup', () => {
  it('deletes through the capability-gated bridge verb and removes the checkpoint store', async () => {
    const stateHome = mkdtempSync(join(tmpdir(), 'dsh-tui-delete-state-'))
    const previous = process.env.XDG_STATE_HOME
    process.env.XDG_STATE_HOME = stateHome
    try {
      for (const file of [checkpointsPath('old-session'), checkpointMetaPath('old-session')]) {
        mkdirSync(dirname(file), { recursive: true })
        writeFileSync(file, '{"version":2,"checkpoints":[]}\n')
      }
      expect(existsSync(checkpointsPath('old-session'))).toBe(true)
      expect(existsSync(checkpointMetaPath('old-session'))).toBe(true)
      const params: unknown[] = []
      const { connection } = makeFakeConnection({
        'session/delete': (request: unknown) => {
          params.push(request)
          return { deleted: true, sessionId: 'old-session', deletedSessionIds: ['old-session'] }
        },
      }, { methods: ['session/delete'] })
      const controller = new SessionController(connection)
      const result = await controller.deleteSession(' old-session ')
      expect(params).toEqual([{ sessionId: 'old-session' }])
      expect(result).toEqual({ sessionId: 'old-session', deletedSessionIds: ['old-session'] })
      expect(existsSync(checkpointsPath('old-session'))).toBe(false)
      expect(existsSync(checkpointMetaPath('old-session'))).toBe(false)
      // Missing store cleanup is a no-op success.
      expect(removeSessionCheckpoints('missing-session')).toEqual({ ok: true, removed: 0 })
      expect(removeSessionCheckpoints('  ')).toEqual({ ok: false, removed: 0, error: 'a session id is required' })
    } finally {
      if (previous === undefined) delete process.env.XDG_STATE_HOME
      else process.env.XDG_STATE_HOME = previous
      rmSync(stateHome, { recursive: true, force: true })
    }
  })

  it('refuses the active session, missing capability and failed bridge delete', async () => {
    const { connection, calls } = makeFakeConnection({ 'session/delete': () => ({ deleted: true }) }, { methods: ['session/delete'] })
    const controller = new SessionController(connection)
    const active = controller.getSnapshot().sessionId
    await expect(controller.deleteSession(active)).rejects.toThrow(/cannot delete the active session/)
    expect(calls.some(call => call[0] === 'session/delete')).toBe(false)
    await expect(controller.deleteSession('')).rejects.toThrow(/delete needs a session id/)

    const capable = makeFakeConnection({
      'session/delete': () => ({ deleted: false, sessionId: 'x' }),
    }, { methods: ['session/delete'] })
    const refused = new SessionController(capable.connection)
    await expect(refused.deleteSession('x-session')).rejects.toThrow(/did not delete/)

    const unadvertised = makeFakeConnection()
    const noCapability = new SessionController(unadvertised.connection)
    await expect(noCapability.deleteSession('x-session')).rejects.toThrow(/session\/delete capability/)
    expect(unadvertised.calls.some(call => call[0] === 'session/delete')).toBe(false)

    const failing = makeFakeConnection({
      'session/delete': () => { throw new Error('bridge refused') },
    }, { methods: ['session/delete'] })
    const broken = new SessionController(failing.connection)
    await expect(broken.deleteSession('x-session')).rejects.toThrow('bridge refused')
  })
})
