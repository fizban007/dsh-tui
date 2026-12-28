import { describe, expect, it, vi } from 'vitest'
import {
  cancelDstSubagent,
  createDstBtwRunner,
  DST_METHODS,
  isDstMethod,
  killDstJob,
  listDstJobs,
  MAX_DST_JOBS,
} from '../src/bridge/dst.js'
import type { SessionState } from '../src/core/session.js'
import { dstProfile } from '../src/profiles/dst/index.js'
import {
  jobsCardLines,
  normalizeJobList,
  showDstJobs,
  showDstSubagents,
  subagentsCardLines,
  type DstJobRow,
} from '../src/profiles/dst/ecosystem.js'
import {
  applyDstNotification,
  dstState,
  dstSubagentTarget,
  orderDstSubagents,
  type DstState,
  type DstSubagentProgress,
} from '../src/profiles/dst/state.js'
import { renderSubagentLane } from '../src/profiles/dst/render.js'
import type { ProfileController, ProfileNotificationHost, ToolEntry } from '../src/profiles/types.js'
import { PALETTES } from '../src/ui/theme.js'
import type { LogContext } from '../src/ui/lines.js'
import type { Span } from '../src/ui/text.js'
import { makeProfileHost, stateWith } from './support/fixtures.js'

function ctxOf(services: Record<string, unknown>): { get(name: string): unknown } {
  return {
    get(name: string) {
      return services[name]
    },
  }
}

function textOf(lines: Span[][]): string {
  return lines.map(line => line.map(span => span.text).join('')).join('\n')
}

function fakeController(
  snapshot: SessionState,
  request: (method: string, params?: unknown) => Promise<unknown>,
): {
  controller: ProfileController
  info: Span[][][]
  notices: Array<{ text: string; style?: string }>
  requests: Array<[string, unknown]>
  setSnapshot: (next: Partial<SessionState>) => void
} {
  let current = snapshot
  const info: Span[][][] = []
  const notices: Array<{ text: string; style?: string }> = []
  const requests: Array<[string, unknown]> = []
  let nextId = 1
  const host: ProfileNotificationHost = {
    get state() { return current },
    set(patch) { current = { ...current, ...patch } },
    addNotice(text, style) { notices.push({ text, ...(style === undefined ? {} : { style }) }) },
    append() {},
    nextItemId: () => nextId++,
    request: (method, params) => {
      requests.push([method, params])
      return request(method, params)
    },
  }
  const controller: ProfileController = {
    profileHost: host,
    getSnapshot: () => current,
    answerApproval: () => {},
    addInfo: lines => { info.push(lines as Span[][]) },
    flash: () => {},
  }
  return {
    controller,
    info,
    notices,
    requests,
    setSnapshot: patch => { current = { ...current, ...patch } },
  }
}

function job(overrides: Record<string, any> = {}): Record<string, any> {
  return {
    id: 'bash-1',
    kind: 'bash',
    label: 'npm run build',
    status: 'running',
    startedAt: 1000,
    output: { total: 0, earliest: 0 },
    ...overrides,
  }
}

function child(overrides: Partial<DstSubagentProgress> = {}): DstSubagentProgress {
  return {
    childId: 'child-1',
    targetSessionId: 'child-1',
    runId: 'r1',
    provider: 'explorer',
    status: 'running',
    steps: [],
    round: 0,
    startedAt: 1,
    ...overrides,
  }
}

function stateWithJobs(bridgeMethods = ['dst/jobs', 'dst/job-kill']): SessionState {
  return stateWith({
    sessionId: 'sess-1',
    profile: 'dst',
    dshProfile: 'dst',
    bridgeMethods: [...bridgeMethods],
    profileExtension: dstProfile,
  })
}

function stateWithSubagents(
  subagents: Record<string, DstSubagentProgress>,
  bridgeMethods = ['dst/subagent-cancel'],
): SessionState {
  return stateWith({
    sessionId: 'sess-1',
    profile: 'dst',
    dshProfile: 'dst',
    bridgeMethods: [...bridgeMethods],
    profileExtension: dstProfile,
    profileState: { planActive: false, todos: [], subagents } satisfies DstState,
  })
}

describe('bridge dst/jobs and dst/job-kill (src/bridge/dst.ts)', () => {
  it('lists session-scoped jobs with bounded, sanitized metadata', async () => {
    const calls: unknown[][] = []
    const ctx = ctxOf({
      jobs: {
        list: (...args: unknown[]) => {
          calls.push(args)
          return [
            job({ id: 'bash-run', label: 'npm run dev', description: 'start server', status: 'running', attached: true, startedAt: 1000 }),
            job({ id: 'bash-done', label: 'npm test', status: 'completed', startedAt: 500, exitCode: 2 }),
          ]
        },
      },
    })
    const result = await listDstJobs({ ctx }, { sessionId: 'sess-1' })
    expect(calls).toEqual([['sess-1']])
    expect(result).toEqual({
      jobs: [
        {
          id: 'bash-run', status: 'running', description: 'start server', command: 'npm run dev',
          attached: true, startedAt: 1000,
        },
        {
          id: 'bash-done', status: 'completed', command: 'npm test', startedAt: 500, exitCode: 2,
        },
      ],
    })
    // No session: calls list() with no caller argument (unowned jobs only).
    calls.length = 0
    await listDstJobs({ ctx }, {})
    expect(calls).toEqual([[]])
    expect(await listDstJobs({ ctx: ctxOf({ jobs: { list: () => null } }) }, {})).toEqual({ jobs: [] })
  })

  it('redacts env secrets and token shapes, strips control/bidi bytes and never leaks output metadata', async () => {
    const envKey = 'DST_TUI_JOBS_TEST_API_KEY'
    const previous = process.env[envKey]
    process.env[envKey] = 'job-env-secret-123'
    try {
      const long = 'x'.repeat(500)
      const ctx = ctxOf({
        jobs: {
          list: () => [
            job({
              id: 'bash-secret',
              label: `deploy --token job-env-secret-123 Authorization: Bearer sk-1234567890abcdef`,
              description: `\u001b]0;evil title\u0007\u202e build \u001b[31mnow\u2066`,
              status: 'running',
              startedAt: 1000,
              owner: 'sess-1',
              output: { total: 999, earliest: 0, spillPaths: ['/tmp/spill-secret'] },
              progress: 'secret progress',
              detail: 'secret detail',
            }),
            job({
              id: 'bash-long',
              label: long,
              description: '\u0000'.repeat(300),
              status: 'completed',
              startedAt: 500,
            }),
          ],
        },
      })
      const result = await listDstJobs({ ctx }, { sessionId: 'sess-1' })
      const first = result.jobs[0]!
      expect(first.id).toBe('bash-secret')
      expect(first.command).toContain('[redacted]')
      expect(first.command).not.toContain('job-env-secret-123')
      expect(first.command).not.toContain('sk-1234567890abcdef')
      expect(first.description).toBe('build now')
      expect(first.description).not.toMatch(/[\u001b\u0007\u202e\u2066]/)
      expect(result.jobs[1]?.command?.length).toBeLessThanOrEqual(240)
      expect(result.jobs[1]?.description).toBeUndefined()
      const serialized = JSON.stringify(result)
      for (const leaked of ['/tmp/spill-secret', 'secret progress', 'secret detail', '"owner"', '"kind"', '"output"']) {
        expect(serialized).not.toContain(leaked)
      }
    } finally {
      if (previous === undefined) delete process.env[envKey]
      else process.env[envKey] = previous
    }
  })

  it('orders active jobs first and bounds the reply to 50 rows', async () => {
    const rows = Array.from({ length: 60 }, (_, index) => job({
      id: `bash-${String(index).padStart(3, '0')}`,
      label: `job ${index}`,
      status: index === 59 ? 'running' : 'completed',
      startedAt: 1000 + index,
    }))
    const result = await listDstJobs({ ctx: ctxOf({ jobs: { list: () => rows } }) }, {})
    expect(result.jobs).toHaveLength(MAX_DST_JOBS)
    expect(result.jobs).toHaveLength(50)
    // The active job appears first even though it was registered last.
    expect(result.jobs[0]?.id).toBe('bash-059')
    expect(result.jobs[0]?.status).toBe('running')
    expect(result.jobs[1]?.id).toBe('bash-058')
    expect(result.jobs.at(-1)?.id).toBe('bash-010')
    // Malformed rows are ignored and unknown statuses map to a safe terminal value.
    const malformed = await listDstJobs({
      ctx: ctxOf({
        jobs: {
          list: () => [
            null, 'bad', { id: '' }, { id: 'bash-x', status: 'mystery', startedAt: 'nope', exitCode: 1.9 },
          ],
        },
      }),
    }, {})
    expect(malformed.jobs).toEqual([{ id: 'bash-x', status: 'failed', exitCode: 1 }])
  })

  it('fails closed when the jobs service or list function is absent', async () => {
    await expect(listDstJobs({ ctx: ctxOf({}) }, {})).rejects
      .toThrow('dst/jobs needs the jobs service in this profile')
    await expect(listDstJobs({ ctx: ctxOf({ jobs: {} }) }, {})).rejects
      .toThrow('dst/jobs needs the jobs service in this profile')
    await expect(listDstJobs({ ctx: ctxOf({ jobs: { list: 'yes' } }) }, {})).rejects
      .toThrow('dst/jobs needs the jobs service in this profile')
    await expect(listDstJobs({
      ctx: ctxOf({ jobs: { list: () => { throw new Error('boom') } } }),
    }, {})).rejects.toThrow('boom')
  })

  it('kills one job through ctx.jobs.kill and reports requested vs already-finished', async () => {
    const calls: unknown[][] = []
    let outcome: 'requested' | 'already-finished' = 'requested'
    const ctx = ctxOf({
      jobs: {
        kill: (...args: unknown[]) => {
          calls.push(args)
          return outcome
        },
      },
    })
    await expect(killDstJob({ ctx }, { sessionId: 'sess-1', jobId: ' bash-1 ' }))
      .resolves.toEqual({ killed: true, jobId: 'bash-1' })
    expect(calls).toEqual([['bash-1', 'sess-1']])
    outcome = 'already-finished'
    await expect(killDstJob({ ctx }, { jobId: 'bash-1' })).resolves.toEqual({ killed: false, jobId: 'bash-1' })
    expect(calls.at(-1)).toEqual(['bash-1'])
    await expect(killDstJob({ ctx }, { jobId: '' })).rejects.toThrow('non-empty jobId')
    await expect(killDstJob({ ctx }, {})).rejects.toThrow('non-empty jobId')
    await expect(killDstJob({ ctx }, { jobId: 42 })).rejects.toThrow('non-empty jobId')
    await expect(killDstJob({ ctx: ctxOf({ jobs: {} }) }, { jobId: 'bash-1' })).rejects
      .toThrow('dst/job-kill needs the jobs service with kill in this profile')
    await expect(killDstJob({ ctx: ctxOf({}) }, { jobId: 'bash-1' })).rejects
      .toThrow('dst/job-kill needs the jobs service with kill in this profile')
    await expect(killDstJob({
      ctx: ctxOf({ jobs: { kill: () => { throw new Error('job belongs to another session') } } }),
    }, { jobId: 'bash-1', sessionId: 'sess-1' })).rejects.toThrow('job belongs to another session')
  })
})

describe('bridge dst/subagent-cancel (src/bridge/dst.ts)', () => {
  it('interrupts one target with user authority and returns the target id', async () => {
    const interrupts: unknown[][] = []
    const descendants: unknown[][] = []
    const ctx = ctxOf({
      subagents: {
        interrupt: (...args: unknown[]) => { interrupts.push(args) },
        listDescendants: async (...args: unknown[]) => {
          descendants.push(args)
          return [{ kind: 'child', id: 'child-1', parentId: 'parent-1', depth: 1 }]
        },
      },
    })
    await expect(cancelDstSubagent({ ctx }, { sessionId: 'parent-1', targetSessionId: ' child-1 ' }))
      .resolves.toEqual({ cancelled: true, targetSessionId: 'child-1' })
    expect(descendants).toEqual([['parent-1']])
    expect(interrupts).toEqual([['child-1', { kind: 'user' }]])
    // Without a parent session the bridge sends the trusted user interrupt unscoped.
    await expect(cancelDstSubagent({ ctx }, { targetSessionId: 'other-child' }))
      .resolves.toEqual({ cancelled: true, targetSessionId: 'other-child' })
    expect(descendants).toHaveLength(1)
    expect(interrupts.at(-1)).toEqual(['other-child', { kind: 'user' }])
  })

  it('refuses a target that does not belong to the optional parent session', async () => {
    const interrupt = vi.fn()
    const ctx = ctxOf({
      subagents: {
        interrupt,
        listDescendants: async () => [{ kind: 'child', id: 'child-1', parentId: 'parent-1', depth: 1 }],
      },
    })
    await expect(cancelDstSubagent({ ctx }, { sessionId: 'parent-1', targetSessionId: 'child-2' }))
      .rejects.toThrow('subagent child-2 does not belong to session parent-1')
    expect(interrupt).not.toHaveBeenCalled()
  })

  it('falls back to the live agents header parent chain when catalogs are unavailable', async () => {
    const interrupt = vi.fn()
    const agents = new Map<string, any>([
      ['grandchild', { session: { header: { parentSession: 'middle' } } }],
      ['middle', { session: { header: { parentSession: 'parent-1' } } }],
      ['stranger', { session: { header: { parentSession: 'other-parent' } } }],
      ['cyclic-a', { session: { header: { parentSession: 'cyclic-b' } } }],
      ['cyclic-b', { session: { header: { parentSession: 'cyclic-a' } } }],
    ])
    const ctx = ctxOf({
      agents: { get: (id: string) => agents.get(id) },
      subagents: {
        interrupt,
        listDescendants: async () => { throw new Error('catalog unavailable') },
      },
    })
    await expect(cancelDstSubagent({ ctx }, { sessionId: 'parent-1', targetSessionId: 'grandchild' }))
      .resolves.toEqual({ cancelled: true, targetSessionId: 'grandchild' })
    expect(interrupt).toHaveBeenCalledWith('grandchild', { kind: 'user' })
    interrupt.mockClear()
    for (const target of ['stranger', 'cyclic-a', 'missing-child']) {
      await expect(cancelDstSubagent({ ctx }, { sessionId: 'parent-1', targetSessionId: target }))
        .rejects.toThrow(`subagent ${target} does not belong to session parent-1`)
    }
    expect(interrupt).not.toHaveBeenCalled()
    // Even when the catalog succeeds without the target, a live ancestry proof is enough.
    const fallbackCtx = ctxOf({
      agents: { get: (id: string) => id === 'child-1' ? { header: { parentSession: 'parent-1' } } : undefined },
      subagents: { interrupt, listDescendants: async () => [] },
    })
    await expect(cancelDstSubagent({ ctx: fallbackCtx }, { sessionId: 'parent-1', targetSessionId: 'child-1' }))
      .resolves.toEqual({ cancelled: true, targetSessionId: 'child-1' })
  })

  it('validates ids and the interrupt function, and propagates interrupt failures', async () => {
    const interrupt = vi.fn(() => { throw new Error('UNAUTHORIZED') })
    const ctx = ctxOf({ subagents: { interrupt } })
    await expect(cancelDstSubagent({ ctx }, {})).rejects.toThrow('targetSessionId must be a non-empty string')
    await expect(cancelDstSubagent({ ctx }, { targetSessionId: '  ' })).rejects
      .toThrow('targetSessionId must be a non-empty string')
    await expect(cancelDstSubagent({ ctx }, { targetSessionId: 42 })).rejects
      .toThrow('targetSessionId must be a non-empty string')
    await expect(cancelDstSubagent({ ctx }, { sessionId: '', targetSessionId: 'child-1' })).rejects
      .toThrow('sessionId must be a non-empty string when provided')
    await expect(cancelDstSubagent({ ctx }, { targetSessionId: 'child-1' }))
      .rejects.toThrow('UNAUTHORIZED')
    await expect(cancelDstSubagent({ ctx }, { sessionId: 'parent-1', targetSessionId: 'child-1' }))
      .rejects.toThrow('does not belong to session parent-1')
    await expect(cancelDstSubagent({ ctx: ctxOf({}) }, { targetSessionId: 'child-1' })).rejects
      .toThrow('dst/subagent-cancel needs the subagents service with interrupt in this profile')
    await expect(cancelDstSubagent({ ctx: ctxOf({ subagents: {} }) }, { targetSessionId: 'child-1' })).rejects
      .toThrow('dst/subagent-cancel needs the subagents service with interrupt in this profile')
    await expect(cancelDstSubagent({
      ctx: ctxOf({ subagents: { interrupt: 'yes' } }),
    }, { targetSessionId: 'child-1' })).rejects
      .toThrow('dst/subagent-cancel needs the subagents service with interrupt in this profile')
  })

  it('registers the three control verbs in the DST runner dispatch', async () => {
    const interrupts: unknown[][] = []
    const ctx = ctxOf({
      jobs: {
        list: () => [job()],
        kill: () => 'requested',
      },
      subagents: {
        interrupt: (...args: unknown[]) => { interrupts.push(args) },
        listDescendants: async () => [{ kind: 'child', id: 'child-1', parentId: 'parent-1', depth: 1 }],
      },
    })
    expect(DST_METHODS).toEqual(expect.arrayContaining(['dst/subagent-cancel', 'dst/jobs', 'dst/job-kill']))
    for (const method of ['dst/subagent-cancel', 'dst/jobs', 'dst/job-kill']) {
      expect(isDstMethod(method)).toBe(true)
    }
    const runner = createDstBtwRunner({
      ctx,
      agentFor: async () => undefined,
      notify: () => {},
      dsh: {} as any,
    })
    expect(await runner.request('dst/jobs', { sessionId: 'sess-1' })).toMatchObject({
      jobs: [{ id: 'bash-1', status: 'running', command: 'npm run build' }],
    })
    expect(await runner.request('dst/job-kill', { sessionId: 'sess-1', jobId: 'bash-1' }))
      .toEqual({ killed: true, jobId: 'bash-1' })
    expect(await runner.request('dst/subagent-cancel', { sessionId: 'parent-1', targetSessionId: 'child-1' }))
      .toEqual({ cancelled: true, targetSessionId: 'child-1' })
    expect(interrupts).toEqual([['child-1', { kind: 'user' }]])
  })
})

describe('DST /jobs UX (src/profiles/dst/ecosystem.ts)', () => {
  it('normalizes untrusted job rows, orders active first and strips unsafe display text', () => {
    const rows = normalizeJobList([
      { id: 'bash-done', status: 'completed', command: 'pnpm test', startedAt: 500, exitCode: 0 },
      { id: 'bash-run', status: 'running', description: '\u001b[31mbuild\u202e\u0007', label: 'pnpm build', attached: true, startedAt: 1000 },
      { id: 'bash-stop', status: 'stopping', startedAt: 100 },
      { id: '' },
      null,
      'bad',
    ])
    expect(rows.map(row => row.id)).toEqual(['bash-stop', 'bash-run', 'bash-done'])
    expect(rows[1]).toEqual({
      id: 'bash-run', status: 'running', description: 'build', command: 'pnpm build', attached: true, startedAt: 1000,
    })
    expect(rows[2]).toEqual({ id: 'bash-done', status: 'completed', command: 'pnpm test', startedAt: 500, exitCode: 0 })
    expect(normalizeJobList(null)).toEqual([])
    expect(normalizeJobList({ jobs: [] })).toEqual([])
    expect(normalizeJobList([{ id: 'x', status: '', description: 'd'.repeat(300), command: 'c'.repeat(400) }])[0])
      .toMatchObject({ id: 'x', status: 'unknown' })
    expect(normalizeJobList([{ id: 'x', command: 'c'.repeat(400) }])[0]?.command?.length).toBeLessThanOrEqual(240)
  })

  it('renders a bounded jobs card with running first, tags, descriptions/commands and the conditional kill hint', () => {
    const rows: DstJobRow[] = [
      { id: 'bash-done', status: 'completed', description: 'tests', command: 'pnpm test', startedAt: 1000, exitCode: 0 },
      { id: 'bash-run', status: 'running', description: 'serve', command: 'pnpm dev', attached: true, startedAt: 5000 },
      { id: 'bash-stop', status: 'stopping', startedAt: 6000 },
    ]
    const lines = jobsCardLines(rows, { now: 8000, canKill: true })
    const text = textOf(lines)
    expect(text).toContain('Jobs (2 running · 1 recent)')
    expect(text).toContain('bash-run')
    expect(text).toContain('running · 3.0s · attached')
    expect(text).toContain('bash-stop')
    expect(text).toContain('stopping · 2.0s')
    expect(text).toContain('bash-done')
    expect(text).toContain('completed · exit 0')
    expect(text).toContain('$ pnpm dev')
    expect(text).toContain('$ pnpm test')
    expect(text).toContain('serve')
    expect(text).toContain('/jobs kill <id>')
    expect(text.indexOf('bash-run')).toBeLessThan(text.indexOf('bash-stop'))
    expect(text.indexOf('bash-stop')).toBeLessThan(text.indexOf('bash-done'))

    // All-finished lists and a non-killable bridge omit the hint.
    const finished = jobsCardLines(rows.filter(row => row.status === 'completed'), { canKill: true, now: 8000 })
    expect(textOf(finished)).toContain('Jobs (1 recent)')
    expect(textOf(finished)).not.toContain('/jobs kill <id>')
    const noKill = jobsCardLines(rows, { canKill: false, now: 8000 })
    expect(textOf(noKill)).not.toContain('/jobs kill <id>')
    // Empty list.
    expect(textOf(jobsCardLines([], { canKill: true }))).toBe('No background jobs.')
    // Unsafe display text and bounded rows.
    const dirty = jobsCardLines([
      { id: 'bash-1', status: 'completed', description: 'a\u001b[31m\u202eb', command: 'x'.repeat(400) },
    ])
    expect(textOf(dirty)).not.toMatch(/[\u001b\u202e]/)
    const many = Array.from({ length: 25 }, (_, index) => ({
      id: `bash-${index}`, status: 'completed', command: `cmd ${index}`, startedAt: 1000 + index,
    }))
    const bounded = jobsCardLines(many)
    expect(textOf(bounded)).toContain('Jobs (25 recent)')
    expect(textOf(bounded)).toContain('… +5 more')
    expect(textOf(bounded)).not.toContain('cmd 4')
    expect(textOf(bounded)).toContain('cmd 24')
  })

  it('lists jobs through dst/jobs, marks killability and hides itself without the capability', async () => {
    const state = stateWithJobs()
    const listed = fakeController(state, async () => ({
      jobs: [
        { id: 'bash-run', status: 'running', command: 'npm run dev', description: 'serve', startedAt: Date.now() - 500 },
        { id: 'bash-done', status: 'completed', command: 'npm test', startedAt: 1, exitCode: 0 },
      ],
    }))
    await showDstJobs(listed.controller, '')
    expect(listed.requests).toEqual([['dst/jobs', { sessionId: 'sess-1' }]])
    expect(listed.notices).toEqual([])
    const card = textOf(listed.info[0]!)
    expect(card).toContain('Jobs (1 running · 1 recent)')
    expect(card).toContain('bash-run')
    expect(card).toContain('/jobs kill <id>')

    const noKill = fakeController(stateWithJobs(['dst/jobs']), async () => ({
      jobs: [{ id: 'bash-run', status: 'running', startedAt: Date.now() - 100 }],
    }))
    await showDstJobs(noKill.controller, '')
    expect(textOf(noKill.info[0]!)).not.toContain('/jobs kill <id>')

    const empty = fakeController(state, async () => ({ jobs: [] }))
    await showDstJobs(empty.controller, '')
    expect(textOf(empty.info[0]!)).toBe('No background jobs.')
    expect(empty.info[0]?.[0]?.[0]?.dim).toBe(true)

    const absent = fakeController(stateWithJobs(['session/cancel']), async () => ({ jobs: [] }))
    await showDstJobs(absent.controller, '')
    expect(absent.requests).toEqual([])
    expect(absent.notices).toEqual([{
      text: 'jobs need the dsh-tui bridge with a mounted jobs service in this profile', style: 'warn',
    }])

    const failed = fakeController(state, async () => { throw new Error('boom') })
    await showDstJobs(failed.controller, '')
    expect(failed.notices).toEqual([{ text: 'jobs failed: boom', style: 'err' }])

    const usage = fakeController(state, async () => ({}))
    await showDstJobs(usage.controller, 'nope')
    expect(usage.notices).toEqual([{ text: 'Usage: /jobs [kill <id>]', style: 'dim' }])
    expect(usage.requests).toEqual([])
  })

  it('discards a jobs reply after the session switched', async () => {
    let release: ((value: unknown) => void) | undefined
    const pending = fakeController(stateWithJobs(), () => new Promise(resolve => { release = resolve }))
    const loading = showDstJobs(pending.controller, '')
    pending.setSnapshot({ sessionId: 'sess-2' })
    release?.({ jobs: [{ id: 'bash-1', status: 'running' }] })
    await loading
    expect(pending.info).toEqual([])
    expect(pending.notices).toEqual([])
  })

  it('kills exact ids and unique prefixes through dst/job-kill and explains refusals', async () => {
    const jobs = [
      { id: 'bash-abc12345', status: 'running', command: 'run a' },
      { id: 'bash-abc99999', status: 'completed', command: 'run b' },
      { id: 'bash-unique777', status: 'running', command: 'run c' },
    ]
    const exact = fakeController(stateWithJobs(), async (method) => (
      method === 'dst/jobs' ? { jobs } : { killed: true }
    ))
    await showDstJobs(exact.controller, 'kill bash-abc12345')
    expect(exact.requests).toEqual([
      ['dst/jobs', { sessionId: 'sess-1' }],
      ['dst/job-kill', { sessionId: 'sess-1', jobId: 'bash-abc12345' }],
    ])
    expect(exact.notices).toEqual([{ text: 'Kill requested for job bash-abc12345', style: 'dim' }])

    const prefix = fakeController(stateWithJobs(), async (method) => (
      method === 'dst/jobs' ? { jobs } : { killed: true }
    ))
    await showDstJobs(prefix.controller, 'kill bash-uniq')
    expect(prefix.requests.at(-1)).toEqual(['dst/job-kill', { sessionId: 'sess-1', jobId: 'bash-unique777' }])
    expect(prefix.notices[0]?.text).toBe('Kill requested for job bash-unique777')

    const already = fakeController(stateWithJobs(), async (method) => (
      method === 'dst/jobs' ? { jobs } : { killed: false }
    ))
    await showDstJobs(already.controller, 'kill bash-abc12345')
    expect(already.notices).toEqual([{ text: 'Job bash-abc12345 was already finished', style: 'dim' }])

    const ambiguous = fakeController(stateWithJobs(), async () => ({ jobs }))
    await showDstJobs(ambiguous.controller, 'kill bash-abc')
    expect(ambiguous.requests).toEqual([['dst/jobs', { sessionId: 'sess-1' }]])
    expect(ambiguous.notices[0]).toMatchObject({ style: 'warn' })
    expect(ambiguous.notices[0]?.text).toContain('ambiguous')

    const unknown = fakeController(stateWithJobs(), async () => ({ jobs }))
    await showDstJobs(unknown.controller, 'kill bash-zzz')
    expect(unknown.requests).toEqual([['dst/jobs', { sessionId: 'sess-1' }]])
    expect(unknown.notices).toEqual([{ text: 'no background job matches "bash-zzz"', style: 'warn' }])

    const noCapability = fakeController(stateWithJobs(['dst/jobs']), async () => ({ jobs }))
    await showDstJobs(noCapability.controller, 'kill bash-abc12345')
    expect(noCapability.requests).toEqual([])
    expect(noCapability.notices).toEqual([{
      text: 'job kill needs the dsh-tui bridge with the jobs kill capability in this profile', style: 'warn',
    }])

    const usage = fakeController(stateWithJobs(), async () => ({ jobs }))
    await showDstJobs(usage.controller, 'kill')
    await showDstJobs(usage.controller, 'kill a b')
    expect(usage.requests).toEqual([])
    expect(usage.notices.every(notice => notice.style === 'dim' && notice.text === 'Usage: /jobs kill <id>')).toBe(true)

    const killWithoutList = fakeController(stateWithJobs(['dst/job-kill']), async () => ({ killed: true }))
    await showDstJobs(killWithoutList.controller, 'kill bash-direct')
    expect(killWithoutList.requests).toEqual([['dst/job-kill', { sessionId: 'sess-1', jobId: 'bash-direct' }]])

    const failedKill = fakeController(stateWithJobs(), async (method) => {
      if (method === 'dst/jobs') return { jobs }
      throw new Error('boom')
    })
    await showDstJobs(failedKill.controller, 'kill bash-unique777')
    expect(failedKill.notices).toEqual([{ text: 'job kill failed: boom', style: 'err' }])

    const failedList = fakeController(stateWithJobs(), async (method) => {
      if (method === 'dst/jobs') throw new Error('list broke')
      return { killed: true }
    })
    await showDstJobs(failedList.controller, 'kill bash-unique777')
    expect(failedList.requests).toEqual([['dst/jobs', { sessionId: 'sess-1' }]])
    expect(failedList.notices).toEqual([{ text: 'jobs failed: list broke', style: 'err' }])
  })

  it('routes /jobs through the DST profile seam', async () => {
    const { controller, info } = fakeController(stateWithJobs(['dst/jobs']), async () => ({ jobs: [] }))
    expect(dstProfile.handleCommand?.('/jobs', '/jobs', '', controller)).toBe(true)
    await vi.waitFor(() => expect(info).toHaveLength(1))
    expect(textOf(info[0]!)).toBe('No background jobs.')
  })
})

describe('DST /subagents UX (src/profiles/dst/state.ts + ecosystem.ts)', () => {
  it('preserves the child target session id from progress events and falls back to childId', () => {
    const { host, snapshot } = makeProfileHost(stateWith())
    applyDstNotification('dsh-tui/subagent-progress', {
      childId: 'kid', targetSessionId: 'child-session-9', runId: 'r1', provider: 'explorer', phase: 'start',
    }, host)
    expect(dstState(snapshot()).subagents['kid']).toMatchObject({
      childId: 'kid', targetSessionId: 'child-session-9', status: 'running', provider: 'explorer',
    })
    applyDstNotification('dsh-tui/subagent-progress', {
      childId: 'kid', runId: 'r1', phase: 'tool', tool: 'read', summary: 'src/a.ts',
    }, host)
    expect(dstSubagentTarget(dstState(snapshot()).subagents['kid']!)).toBe('child-session-9')
    applyDstNotification('dsh-tui/subagent-progress', {
      childId: 'kid2', runId: 'r2', provider: 'reviewer', phase: 'start',
    }, host)
    expect(dstState(snapshot()).subagents['kid2']?.targetSessionId).toBe('kid2')
  })

  it('orders running children before recent finished ones with stable 1-based indices', () => {
    const rows = orderDstSubagents({
      recent: child({ childId: 'recent', targetSessionId: 'recent', status: 'done', startedAt: 300 }),
      older: child({ childId: 'older', targetSessionId: 'older', status: 'error', startedAt: 100 }),
      runningNew: child({ childId: 'runningNew', targetSessionId: 'runningNew', status: 'running', startedAt: 200 }),
      runningOld: child({ childId: 'runningOld', targetSessionId: 'runningOld', status: 'running', startedAt: 50 }),
    })
    expect(rows.map(row => [row.index, dstSubagentTarget(row.entry)])).toEqual([
      [1, 'runningOld'], [2, 'runningNew'], [3, 'recent'], [4, 'older'],
    ])
  })

  it('renders a bounded subagent card with indices, short ids, role, active tool and conditional hint', () => {
    const rows = orderDstSubagents({
      a: child({
        childId: 'kid-a', targetSessionId: '12345678-aaaa-bbbb', provider: 'explorer', startedAt: 100,
        steps: [{ tool: 'read', args: 'src/a.ts', text: 'read src/a.ts' }],
      }),
      b: child({
        childId: 'kid-b', targetSessionId: '87654321-cccc', provider: 'reviewer', status: 'done',
        startedAt: 200, durationMs: 4200,
      }),
    })
    const card = subagentsCardLines(rows)
    const text = textOf(card)
    expect(text).toContain('Subagents (1 running · 1 recent)')
    expect(text).toContain('#1')
    expect(text).toContain('12345678')
    expect(text).not.toContain('12345678-aaaa-bbbb')
    expect(text).toContain('running')
    expect(text).toContain('explorer')
    expect(text).toContain('read src/a.ts')
    expect(text).toContain('#2')
    expect(text).toContain('done')
    expect(text).toContain('reviewer')
    expect(text).toContain('4.2s')
    expect(text).toContain('/subagents cancel <#|id|path>')
    expect(textOf(subagentsCardLines(rows, { canCancel: false }))).not.toContain('/subagents cancel')
    // Only finished children: no cancel hint.
    const finished = orderDstSubagents({ b: rows[1]!.entry })
    expect(textOf(subagentsCardLines(finished))).not.toContain('/subagents cancel')
    // Empty.
    expect(textOf(subagentsCardLines([]))).toBe('No subagents in this session.')
    // Unsafe text is sanitized and oversized lists are bounded with an overflow row.
    const many = orderDstSubagents(Object.fromEntries(Array.from({ length: 15 }, (_, index) => [
      `k${index}`,
      child({
        childId: `k${index}`,
        targetSessionId: `id-${index}`,
        provider: `p\u001b[31m\u202e${index}`,
        status: 'done',
        startedAt: 1000 - index,
        steps: [{ text: 's\u0007\u2066' }],
      }),
    ])))
    const bounded = textOf(subagentsCardLines(many))
    expect(bounded).toContain('… +3 more')
    expect(bounded).not.toMatch(/[\u001b\u202e\u0007\u2066]/)
    expect(bounded).not.toContain('#13')
  })

  it('shows the card, resolves #{index} and ids, and reports no-running/not-running/ambiguous cases', async () => {
    const runningRows = {
      old: child({ childId: 'kid-old', targetSessionId: 'aaaaaaaa-1111', provider: 'explorer', startedAt: 100 }),
      new: child({ childId: 'kid-new', targetSessionId: 'bbbbbbbb-2222', provider: 'reviewer', startedAt: 200 }),
      done: child({
        childId: 'kid-done', targetSessionId: 'cccccccc-3333', provider: 'writer', status: 'done', startedAt: 300,
      }),
    }
    const listed = fakeController(stateWithSubagents(runningRows), async () => ({}))
    await showDstSubagents(listed.controller, '')
    expect(listed.requests).toEqual([])
    const card = textOf(listed.info[0]!)
    expect(card).toContain('#1')
    expect(card).toContain('aaaaaaaa')
    expect(card).toContain('#2')
    expect(card).toContain('/subagents cancel <#|id|path>')

    // No argument with multiple running asks which one, without a request.
    const multiple = fakeController(stateWithSubagents(runningRows), async () => ({}))
    await showDstSubagents(multiple.controller, 'cancel')
    expect(multiple.requests).toEqual([])
    expect(multiple.notices[0]).toMatchObject({ style: 'dim' })
    expect(multiple.notices[0]?.text).toContain('/subagents cancel <#|id|path>')

    // Cancel by card index.
    const byIndex = fakeController(stateWithSubagents(runningRows), async () => ({ cancelled: true }))
    await showDstSubagents(byIndex.controller, 'cancel #1')
    expect(byIndex.requests).toEqual([[
      'dst/subagent-cancel', { sessionId: 'sess-1', targetSessionId: 'aaaaaaaa-1111' },
    ]])
    expect(byIndex.notices).toEqual([{
      text: 'Cancellation requested for subagent #1 (aaaaaaaa)', style: 'dim',
    }])

    // Cancel by full id and by unique prefix; #2 is the newer running child.
    const byPrefix = fakeController(stateWithSubagents(runningRows), async () => ({ cancelled: true }))
    await showDstSubagents(byPrefix.controller, 'cancel BBBB')
    expect(byPrefix.requests).toEqual([[
      'dst/subagent-cancel', { sessionId: 'sess-1', targetSessionId: 'bbbbbbbb-2222' },
    ]])
    expect(byPrefix.notices[0]?.text).toContain('#2 (bbbbbbbb)')
    const byId = fakeController(stateWithSubagents(runningRows), async () => ({ cancelled: true }))
    await showDstSubagents(byId.controller, 'cancel cccccccc-3333')
    expect(byId.requests).toEqual([])
    expect(byId.notices).toEqual([{
      text: 'Subagent #3 (cccccccc) is not running', style: 'dim',
    }])

    // Not running by index, unknown index, unknown id, ambiguous prefix.
    const notRunning = fakeController(stateWithSubagents(runningRows), async () => ({}))
    await showDstSubagents(notRunning.controller, 'cancel #3')
    expect(notRunning.requests).toEqual([])
    expect(notRunning.notices[0]?.text).toContain('is not running')
    const badIndex = fakeController(stateWithSubagents(runningRows), async () => ({}))
    await showDstSubagents(badIndex.controller, 'cancel #99')
    expect(badIndex.notices[0]).toEqual({ text: 'no subagent matches "#99"', style: 'warn' })
    const unknown = fakeController(stateWithSubagents(runningRows), async () => ({}))
    await showDstSubagents(unknown.controller, 'cancel zzzz')
    expect(unknown.notices[0]).toEqual({ text: 'no subagent matches "zzzz"', style: 'warn' })
    const ambiguous = fakeController(stateWithSubagents({
      a: child({ childId: 'kid-a', targetSessionId: 'prefix-same-1' }),
      b: child({ childId: 'kid-b', targetSessionId: 'prefix-same-2' }),
    }), async () => ({}))
    await showDstSubagents(ambiguous.controller, 'cancel prefix-same')
    expect(ambiguous.requests).toEqual([])
    expect(ambiguous.notices[0]).toMatchObject({ style: 'warn' })
    expect(ambiguous.notices[0]?.text).toContain('ambiguous')
  })

  it('auto-cancels the sole running child, handles zero running and keeps replies session-fenced', async () => {
    const done = child({ childId: 'kid-done', targetSessionId: 'done-target', status: 'done' })
    const sole = child({ childId: 'kid-only', targetSessionId: 'only-target', provider: 'explorer' })
    const auto = fakeController(stateWithSubagents({ done, sole }), async () => ({ cancelled: true }))
    await showDstSubagents(auto.controller, 'cancel')
    expect(auto.requests).toEqual([[
      'dst/subagent-cancel', { sessionId: 'sess-1', targetSessionId: 'only-target' },
    ]])
    expect(auto.notices[0]?.text).toContain('Cancellation requested for subagent #1 (only-tar)')

    const none = fakeController(stateWithSubagents({ done }), async () => ({}))
    await showDstSubagents(none.controller, 'cancel')
    expect(none.requests).toEqual([])
    expect(none.notices).toEqual([{ text: 'No subagents are running', style: 'dim' }])

    let release: ((value: unknown) => void) | undefined
    const pending = fakeController(stateWithSubagents({ sole }), () => new Promise(resolve => { release = resolve }))
    const cancelling = showDstSubagents(pending.controller, 'cancel')
    pending.setSnapshot({ sessionId: 'sess-2' })
    release?.({ cancelled: true })
    await cancelling
    expect(pending.notices).toEqual([])
  })

  it('fails closed without the capability, surfaces RPC failures and validates command syntax', async () => {
    const sole = child({ childId: 'kid-only', targetSessionId: 'only-target' })
    const absent = fakeController(stateWithSubagents({ sole }, ['session/cancel']), async () => ({}))
    await showDstSubagents(absent.controller, '')
    expect(absent.requests).toEqual([])
    expect(absent.notices).toEqual([{
      text: 'subagents need the dsh-tui bridge with the subagent interrupt capability in this profile', style: 'warn',
    }])

    const failed = fakeController(stateWithSubagents({ sole }), async () => { throw new Error('boom') })
    await showDstSubagents(failed.controller, 'cancel #1')
    expect(failed.notices).toEqual([{ text: 'subagent cancel failed: boom', style: 'err' }])

    const refused = fakeController(stateWithSubagents({ sole }), async () => ({ cancelled: false }))
    await showDstSubagents(refused.controller, 'cancel #1')
    expect(refused.notices).toEqual([{
      text: 'Subagent #1 (only-tar) was not cancelled', style: 'dim',
    }])

    const usage = fakeController(stateWithSubagents({ sole }), async () => ({}))
    await showDstSubagents(usage.controller, 'nope')
    expect(usage.notices.at(-1)).toEqual({ text: 'Usage: /subagents [cancel [#|id|path]]', style: 'dim' })
    await showDstSubagents(usage.controller, 'cancel #1 extra')
    expect(usage.notices.at(-1)).toEqual({ text: 'Usage: /subagents cancel [#|id|path]', style: 'dim' })
    expect(usage.requests).toEqual([])
  })

  it('routes /subagents through the DST profile seam', async () => {
    const { controller, info } = fakeController(stateWithSubagents({}), async () => ({}))
    expect(dstProfile.handleCommand?.('/subagents', '/subagents', '', controller)).toBe(true)
    await vi.waitFor(() => expect(info).toHaveLength(1))
    expect(textOf(info[0]!)).toBe('No subagents in this session.')
  })

  it('shows the same stable #n on a running subagent lane when a live child matches', () => {
    const state = stateWithSubagents({
      old: child({
        childId: 'kid-old', targetSessionId: 'kid-old', provider: 'explorer', startedAt: 100,
        steps: [{ tool: 'read', args: 'src/a.ts', text: 'read src/a.ts' }],
      }),
      newer: child({
        childId: 'kid-new', targetSessionId: 'kid-new', provider: 'reviewer', startedAt: 200,
        steps: [{ tool: 'bash', args: 'pnpm test', text: 'bash pnpm test' }],
      }),
    })
    const entry: ToolEntry = {
      call: {
        id: 1, kind: 'tool-call', callId: 'sub-1', name: 'subagent', startedAt: 0,
        args: JSON.stringify({ agent: 'reviewer', task: 'review the diff' }),
      },
    }
    const logCtx: LogContext = {
      width: 120,
      thinking: 'titles',
      expanded: false,
      palette: PALETTES.dark,
      profile: dstProfile,
      profileState: state.profileState,
      now: 1000,
    }
    const rendered = renderSubagentLane(entry, logCtx, {})!
    const header = rendered[0]!.spans.map(span => span.text).join('')
    expect(header).toContain(' ├─ ')
    expect(header).toContain('Reviewer')
    expect(header).toContain(' · #2')
    expect(header).toContain('running')
    // A lane with no live child keeps its header uncluttered (no dangling index).
    const waiting = renderSubagentLane(entry, { ...logCtx, profileState: undefined }, {})!
    expect(waiting[0]!.spans.map(span => span.text).join('')).not.toContain(' · #')
  })
})
