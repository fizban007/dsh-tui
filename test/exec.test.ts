import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, truncateSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import {
  ExecUsageError, FLARE_ANSWER_FORMAT_METHOD, MAX_EXEC_ANSWER_FORMAT_BYTES, MAX_EXEC_FIELD_BYTES, MAX_EXEC_IMAGE_BYTES,
  MAX_EXEC_IMAGE_BYTES as IMAGE_CAP, MAX_EXEC_LINE_BYTES, MAX_EXEC_DEPTH, MAX_EXEC_TIMEOUT_MS, assertExecAnswerFormatExclusive,
  assertExecOutputSchemaStdinFree, assertExecToolFilter, detectImageMimeType, encodeExecEventLine, encodeExecFinalLine, execErrorRecord,
  loadExecAnswerFormat, loadExecImage, loadExecImages, parseExecIncludeDeltas, parseExecMaxTurns, parseExecOutputFormat,
  parseExecPermission, parseExecTimeout, parseExecToolList, promptReadsStdin, resolveExecPrompt, runExec, safeJsonStringify,
} from '../src/commands/exec.js'
import type { Connection } from '../src/dsh/connection.js'
import type { ResolvedProfile } from '../src/types.js'
import { FLARE_BRIDGE_METHODS, makeFakeConnection } from './support/fixtures.js'

/** A PNG's magic bytes: the only thing `--image` validation trusts. */
const PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d])
const JPEG_BYTES = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10])
const GIF_BYTES = Buffer.from('GIF89a\x01\x00\x01\x00', 'latin1')
const WEBP_BYTES = Buffer.concat([Buffer.from('RIFF', 'latin1'), Buffer.from([0x10, 0, 0, 0]), Buffer.from('WEBP', 'latin1')])

function scratch(): string {
  return mkdtempSync(join(tmpdir(), 'dsh-tui-exec-'))
}

function profile(cwd = '/work', env: Record<string, string> = { API_KEY: 'sk-secret-12345678' }): ResolvedProfile {
  return { name: 'flare', dshProfile: 'flare', dshHome: '/tmp/.dsh', cwd, patches: [], env }
}

/** Capture the two output surfaces `runExec` uses. */
async function captureRun(run: () => Promise<number>): Promise<{ code: number; out: string; err: string }> {
  const out: string[] = []
  const err: string[] = []
  const log = vi.spyOn(console, 'log').mockImplementation((...parts: unknown[]) => { out.push(parts.map(String).join(' ')) })
  const error = vi.spyOn(console, 'error').mockImplementation((...parts: unknown[]) => { err.push(parts.map(String).join(' ')) })
  const write = vi.spyOn(process.stdout, 'write').mockImplementation(((chunk: string | Uint8Array, encodingOrCallback?: unknown, maybeCallback?: unknown) => {
    out.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'))
    const callback = typeof encodingOrCallback === 'function' ? encodingOrCallback : maybeCallback
    ;(callback as ((error?: Error | null) => void) | undefined)?.(null)
    return true
  }) as unknown as typeof process.stdout.write)
  try {
    const code = await run()
    return { code, out: out.join(''), err: err.join('\n') }
  } finally {
    log.mockRestore()
    error.mockRestore()
    write.mockRestore()
  }
}

/** Drive one scripted fake connection through `runExec`. */
function fakeFor(handlers: Record<string, (params: any) => unknown>) {
  return makeFakeConnection(handlers, { profile: { cwd: '/work' } })
}

type Fake = ReturnType<typeof fakeFor>

function events(fake: Fake, sid: () => string) {
  return {
    assistant(text: string, reasoning = '') {
      fake.notify('session.event', {
        sessionId: sid(),
        event: {
          type: 'assistant/message',
          data: {
            message: {
              content: [
                ...(reasoning.length > 0 ? [{ type: 'reasoning', thinking: reasoning }] : []),
                ...(text.length > 0 ? [{ type: 'text', text }] : []),
              ],
            },
          },
        },
      })
    },
    turnEnd(kind: string) {
      fake.notify('session.event', { sessionId: sid(), event: { type: 'turn/end', data: { turn: 1, reason: { kind } } } })
    },
    status(status: 'running' | 'idle') {
      fake.notify('session.status', { sessionId: sid(), status })
    },
    toolCall(name: string, args: string) {
      fake.notify('session.event', { sessionId: sid(), event: { type: 'tool/call', data: { name, arguments: args } } })
    },
    toolResult(name: string, text: string, isError = false, callId = 'c1') {
      fake.notify('session.event', {
        sessionId: sid(),
        event: { type: 'tool/result', data: { name, callId, message: { content: [{ type: 'text', text }], isError } } },
      })
    },
    stream(chunk: Record<string, unknown>) {
      fake.notify('dsh-tui/stream', { sessionId: sid(), chunk })
    },
    workerProgress(params: Record<string, unknown>) {
      fake.notify('dsh-tui/worker-progress', { sessionId: sid(), ...params })
    },
  }
}

// ---- input validation helpers ---------------------------------------------------------------- //

describe('dst exec input helpers', () => {
  it('parses --timeout durations into milliseconds and rejects bad values', () => {
    expect(parseExecTimeout('30s')).toBe(30_000)
    expect(parseExecTimeout('2m')).toBe(120_000)
    expect(parseExecTimeout('5000ms')).toBe(5_000)
    expect(parseExecTimeout('1h')).toBe(3_600_000)
    // A plain number is seconds, GNU `timeout`'s convention.
    expect(parseExecTimeout('30')).toBe(30_000)
    expect(parseExecTimeout('1.5s')).toBe(1_500)
    for (const bad of ['0', '0s', 'abc', '-5', '', '5 days']) {
      expect(() => parseExecTimeout(bad), bad).toThrow(ExecUsageError)
    }
  })

  it('validates --permission names', () => {
    expect(parseExecPermission('read-only')).toBe('read-only')
    expect(parseExecPermission('  workspace-write  ')).toBe('workspace-write')
    expect(() => parseExecPermission('')).toThrow(ExecUsageError)
    expect(() => parseExecPermission('   ')).toThrow(ExecUsageError)
  })

  it('validates --image files by magic bytes, size and readability', () => {
    const dir = scratch()
    try {
      expect(detectImageMimeType(PNG_BYTES)).toBe('image/png')
      expect(detectImageMimeType(JPEG_BYTES)).toBe('image/jpeg')
      expect(detectImageMimeType(GIF_BYTES)).toBe('image/gif')
      expect(detectImageMimeType(WEBP_BYTES)).toBe('image/webp')
      expect(detectImageMimeType(Buffer.from('<html>not an image</html>'))).toBeUndefined()
      expect(detectImageMimeType(Buffer.alloc(0))).toBeUndefined()

      const pngPath = join(dir, 'shot.png')
      writeFileSync(pngPath, PNG_BYTES)
      const block = loadExecImage(pngPath)
      expect(block).toEqual({
        type: 'image',
        data: PNG_BYTES.toString('base64'),
        mimeType: 'image/png',
        name: 'shot.png',
      })

      // A `.png` name with non-image bytes is refused (fail closed, exit 2 upstream).
      const liar = join(dir, 'liar.png')
      writeFileSync(liar, '<html>just markup</html>')
      expect(() => loadExecImage(liar)).toThrow(/magic bytes did not match/)

      const empty = join(dir, 'empty.png')
      writeFileSync(empty, '')
      expect(() => loadExecImage(empty)).toThrow(/is empty/)

      // Oversized: a sparse file one byte past the cap (16 MiB) never gets read into memory.
      const huge = join(dir, 'huge.png')
      writeFileSync(huge, PNG_BYTES)
      truncateSync(huge, MAX_EXEC_IMAGE_BYTES + 1)
      expect(() => loadExecImage(huge)).toThrow(new RegExp(String(IMAGE_CAP)))

      expect(() => loadExecImage(join(dir, 'missing.png'))).toThrow(ExecUsageError)
      expect(() => loadExecImage(dir)).toThrow(/is not a regular file/)

      const jpegPath = join(dir, 'photo.jpg')
      writeFileSync(jpegPath, JPEG_BYTES)
      const all = loadExecImages([pngPath, jpegPath])
      expect(all.map(image => image.mimeType)).toEqual(['image/png', 'image/jpeg'])
      expect(all.map(image => image.name)).toEqual(['shot.png', 'photo.jpg'])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('resolves the prompt from words, stdin, "-" and --prompt-file with explicit conflicts', async () => {
    const dir = scratch()
    try {
      const neverStdin = async (): Promise<string> => { throw new Error('stdin must not be read') }
      // Positional words join with single spaces.
      expect(await resolveExecPrompt({ words: ['fix', 'the', 'bug'], stdinTty: true, readStdin: neverStdin })).toBe('fix the bug')
      // `-` reads stdin verbatim (trailing newline preserved).
      expect(await resolveExecPrompt({ words: ['-'], stdinTty: true, readStdin: async () => 'verbatim\n' })).toBe('verbatim\n')
      // Piped stdin (no words, not a TTY) strips the trailing newline a heredoc/echo leaves.
      expect(await resolveExecPrompt({ words: [], stdinTty: false, readStdin: async () => 'piped prompt\n' })).toBe('piped prompt')
      // --prompt-file wins over stdin and positional words are a conflict.
      const promptFile = join(dir, 'prompt.txt')
      writeFileSync(promptFile, 'from a file\n')
      expect(await resolveExecPrompt({ words: [], promptFile, stdinTty: false, readStdin: neverStdin })).toBe('from a file\n')
      await expect(resolveExecPrompt({ words: ['hello'], promptFile, stdinTty: true, readStdin: neverStdin })).rejects.toThrow(/either --prompt-file or positional/)
      // Empty sources are usage errors, never an empty prompt sent to dsh.
      await expect(resolveExecPrompt({ words: [], stdinTty: false, readStdin: async () => '' })).rejects.toThrow(/stdin was empty/)
      await expect(resolveExecPrompt({ words: ['-'], stdinTty: true, readStdin: async () => '   \n' })).rejects.toThrow(/stdin was empty/)
      await expect(resolveExecPrompt({ words: [], stdinTty: true, readStdin: neverStdin })).rejects.toThrow(/exec needs a prompt/)
      await expect(resolveExecPrompt({ words: ['-', 'extra'], stdinTty: true, readStdin: neverStdin })).rejects.toThrow(/no prompt words beside it/)
      const emptyFile = join(dir, 'empty.txt')
      writeFileSync(emptyFile, '  \n')
      await expect(resolveExecPrompt({ words: [], promptFile: emptyFile, stdinTty: true, readStdin: neverStdin })).rejects.toThrow(/is empty/)
      await expect(resolveExecPrompt({ words: [], promptFile: join(dir, 'nope.txt'), stdinTty: true, readStdin: neverStdin })).rejects.toThrow(/--prompt-file/)
      await expect(resolveExecPrompt({ words: ['   '], stdinTty: true, readStdin: neverStdin })).rejects.toThrow(/non-empty prompt/)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

// ---- runExec end to end ----------------------------------------------------------------------- //

describe('runExec (dst exec) over a scripted connection', () => {
  it('prints only the final answer on stdout and leaves stderr quiet on a clean success', async () => {
    let sid = ''
    let fake!: Fake
    fake = fakeFor({
      'session/query': (params) => { sid = params.sessionId; return { kind: 'prompt', messageId: 'm1' } },
      'session/wait': () => {
        const e = events(fake, () => sid)
        // An earlier step's text must not win over the final assistant message.
        e.assistant('intermediate', 'weighing it')
        e.turnEnd('completed')
        e.assistant('the final answer')
        e.turnEnd('completed')
        return {}
      },
    })
    const result = await captureRun(() => runExec({
      profile: profile(), mode: 'bridge', prompt: 'hello', connect: async () => fake.connection,
    }))
    expect(result.code).toBe(0)
    expect(result.out).toBe('the final answer\n')
    expect(result.err).toBe('')
    // The query carried the prompt as a text content block.
    expect(fake.calls.find(([method]) => method === 'session/query')).toEqual([
      'session/query', { sessionId: sid, contentBlocks: [{ type: 'text', text: 'hello' }] },
    ])
  })

  it('settles the turn with session/wait and surfaces an unrecovered agent failure', async () => {
    let sid = ''
    const order: string[] = []
    let fake!: Fake
    fake = fakeFor({
      'session/query': (params) => { sid = params.sessionId; return { kind: 'prompt', messageId: 'm1' } },
      'session/wait': async () => {
        await new Promise(resolve => { setTimeout(resolve, 20) })
        order.push('wait-resolved')
        const e = events(fake, () => sid)
        e.assistant('late subagent work done')
        e.turnEnd('completed')
        return {}
      },
    })
    const ok = await captureRun(async () => {
      const code = await runExec({ profile: profile(), mode: 'bridge', prompt: 'hello', connect: async () => fake.connection })
      order.push('run-returned')
      return code
    })
    expect(ok.code).toBe(0)
    expect(ok.out).toBe('late subagent work done\n')
    // session/query settles before the wait resolves; the runner must not return early.
    expect(order).toEqual(['wait-resolved', 'run-returned'])

    // An unrecovered agent error rejects `session/wait`: stderr names it, nothing on stdout.
    let failing!: Fake
    failing = fakeFor({
      'session/query': (params) => { params.sessionId; return { kind: 'prompt', messageId: 'm1' } },
      'session/wait': async () => { throw new Error('subagent crashed: unrecovered agent/error') },
    })
    const failed = await captureRun(() => runExec({
      profile: profile(), mode: 'bridge', prompt: 'hello', connect: async () => failing.connection,
    }))
    expect(failed.code).toBe(1)
    expect(failed.out).toBe('')
    expect(failed.err).toContain('subagent crashed: unrecovered agent/error')
  })

  it('falls back to notification settlement when the server has no session/wait', async () => {
    let sid = ''
    let fake!: Fake
    fake = fakeFor({
      'session/query': (params) => { sid = params.sessionId; return { kind: 'prompt', messageId: 'm1' } },
      'session/wait': async () => {
        throw Object.assign(new Error('unknown DeepSeek Harness SDK runtime method: session/wait'), { code: -32601 })
      },
    })
    const run = captureRun(() => runExec({
      profile: profile(), mode: 'stock', prompt: 'hello', connect: async () => fake.connection,
    }))
    await vi.waitFor(() => { expect(fake.calls.some(([method]) => method === 'session/wait')).toBe(true) })
    const e = events(fake, () => sid)
    e.status('running')
    e.assistant('answer from the fallback path')
    e.turnEnd('completed')
    e.status('idle')
    const result = await run
    expect(result.code).toBe(0)
    expect(result.out).toBe('answer from the fallback path\n')
    expect(result.err).toBe('')
  })

  it('resumes with --resume, forwarding --permission as permissionMode', async () => {
    let fake!: Fake
    fake = fakeFor({
      'session/resume': () => ({}),
      'session/query': () => ({ kind: 'prompt', messageId: 'm1' }),
      'session/wait': () => {
        const e = events(fake, () => 'stored-session-1')
        e.assistant('continued')
        e.turnEnd('completed')
        return {}
      },
    })
    const result = await captureRun(() => runExec({
      profile: profile(), mode: 'bridge', prompt: 'follow up', resumeId: 'stored-session-1', permission: 'read-only',
      connect: async () => fake.connection,
    }))
    expect(result.code).toBe(0)
    expect(result.out).toBe('continued\n')
    expect(fake.calls.find(([method]) => method === 'session/resume')).toEqual([
      'session/resume', { sessionId: 'stored-session-1', permissionMode: 'read-only' },
    ])
    expect(fake.calls.find(([method]) => method === 'session/query')?.[1]).toMatchObject({ sessionId: 'stored-session-1' })
    // A resumed session never calls session/set-permission: permissionMode rode session/resume.
    expect(fake.calls.some(([method]) => method === 'session/set-permission')).toBe(false)
  })

  it('resolves --resume <title> and <id prefix> through session/list before resuming', async () => {
    let fake!: Fake
    const listed = [
      { sessionId: 'abc12345-1111-2222-3333-444455556666', title: 'Fix login bug' },
      { sessionId: 'abc12345-9999-8888-7777-666655554444', title: 'Fix login tests' },
    ]
    fake = fakeFor({
      'session/list': () => ({ sessions: listed, total: listed.length }),
      'session/resume': () => ({}),
      'session/query': () => ({ kind: 'prompt', messageId: 'm1' }),
      'session/wait': () => {
        const e = events(fake, () => 'abc12345-1111-2222-3333-444455556666')
        e.assistant('continued by title')
        e.turnEnd('completed')
        return {}
      },
    })
    const byTitle = await captureRun(() => runExec({
      profile: profile(), mode: 'bridge', prompt: 'follow up', resumeId: 'fix-login-bug',
      connect: async () => fake.connection,
    }))
    expect(byTitle.code).toBe(0)
    expect(byTitle.out).toBe('continued by title\n')
    expect(fake.calls.find(([method]) => method === 'session/list')).toEqual([
      'session/list', { limit: 1000 },
    ])
    expect(fake.calls.find(([method]) => method === 'session/resume')).toEqual([
      'session/resume', { sessionId: 'abc12345-1111-2222-3333-444455556666' },
    ])

    // A unique six-character id prefix resolves to the same session.
    const second = fakeFor({
      'session/list': () => ({ sessions: [{ sessionId: 'deadbeef-1111-2222-3333-444455556666', title: 'Other' }] }),
      'session/resume': () => ({}),
      'session/query': () => ({ kind: 'prompt', messageId: 'm1' }),
      'session/wait': () => {
        const e = events(second, () => 'deadbeef-1111-2222-3333-444455556666')
        e.turnEnd('completed')
        return {}
      },
    })
    const byPrefix = await captureRun(() => runExec({
      profile: profile(), mode: 'bridge', prompt: 'follow up', resumeId: 'deadbe',
      connect: async () => second.connection,
    }))
    expect(byPrefix.code).toBe(0)
    expect(second.calls.find(([method]) => method === 'session/resume')).toEqual([
      'session/resume', { sessionId: 'deadbeef-1111-2222-3333-444455556666' },
    ])
  })

  it('fails --resume <title-or-id> cleanly on no match and ambiguity without resuming', async () => {
    const sessions = [
      { sessionId: '11111111-aaaa-bbbb-cccc-dddddddddddd', title: 'Fix login bug' },
      { sessionId: '22222222-aaaa-bbbb-cccc-dddddddddddd', title: 'Fix login tests' },
    ]
    const noMatch = fakeFor({
      'session/list': () => ({ sessions }),
      'session/resume': () => ({}),
      'session/query': () => ({ kind: 'prompt' }),
    })
    const missing = await captureRun(() => runExec({
      profile: profile(), mode: 'bridge', prompt: 'hi', resumeId: 'no-such-session',
      outputFormat: 'json', connect: async () => noMatch.connection,
    }))
    expect(missing.code).toBe(1)
    expect(missing.err).toContain('No session matching "no-such-session"')
    expect(noMatch.calls.some(([method]) => method === 'session/resume')).toBe(false)
    expect(noMatch.calls.some(([method]) => method === 'session/query')).toBe(false)
    const missingRecord = JSON.parse(missing.out.trim()) as Record<string, any>
    expect(missingRecord).toMatchObject({ type: 'error', code: 'resume', exitCode: 1 })
    expect(String(missingRecord.message)).toContain('No session matching "no-such-session"')

    const ambiguous = fakeFor({
      'session/list': () => ({ sessions }),
      'session/resume': () => ({}),
      'session/query': () => ({ kind: 'prompt' }),
    })
    const conflict = await captureRun(() => runExec({
      profile: profile(), mode: 'bridge', prompt: 'hi', resumeId: 'login',
      connect: async () => ambiguous.connection,
    }))
    expect(conflict.code).toBe(1)
    expect(conflict.err).toContain('Ambiguous session "login"')
    expect(conflict.err).toContain('11111111  Fix login bug')
    expect(conflict.err).toContain('22222222  Fix login tests')
    expect(ambiguous.calls.some(([method]) => method === 'session/resume')).toBe(false)
    expect(ambiguous.calls.some(([method]) => method === 'session/query')).toBe(false)
  })

  it('continues the latest session for the cwd with -c, and fails cleanly when there is none', async () => {
    let fake!: Fake
    fake = fakeFor({
      'session/list': () => ({ sessions: [{ sessionId: 'latest-1', cwd: '/work' }], total: 1 }),
      'session/resume': () => ({}),
      'session/query': () => ({ kind: 'prompt', messageId: 'm1' }),
      'session/wait': () => {
        const e = events(fake, () => 'latest-1')
        e.assistant('continued latest')
        e.turnEnd('completed')
        return {}
      },
    })
    const result = await captureRun(() => runExec({
      profile: profile(), mode: 'bridge', prompt: 'next', continueLatest: true, connect: async () => fake.connection,
    }))
    expect(result.code).toBe(0)
    expect(result.out).toBe('continued latest\n')
    expect(fake.calls.find(([method]) => method === 'session/list')).toEqual([
      'session/list', { cwd: '/work', limit: 1 },
    ])
    expect(fake.calls.find(([method]) => method === 'session/resume')).toEqual(['session/resume', { sessionId: 'latest-1' }])

    const empty = fakeFor({ 'session/list': () => ({ sessions: [], total: 0 }) })
    const none = await captureRun(() => runExec({
      profile: profile(), mode: 'bridge', prompt: 'next', continueLatest: true, connect: async () => empty.connection,
    }))
    expect(none.code).toBe(1)
    expect(none.out).toBe('')
    expect(none.err).toContain('no previous session for /work')
    expect(empty.calls.some(([method]) => method === 'session/query')).toBe(false)
  })

  it('applies --permission through session/set-permission on a fresh session, before prompt 1', async () => {
    let sid = ''
    let fake!: Fake
    fake = fakeFor({
      'session/set-permission': () => ({ preset: 'read-only' }),
      'session/query': (params) => { sid = params.sessionId; return { kind: 'prompt', messageId: 'm1' } },
      'session/wait': () => {
        const e = events(fake, () => sid)
        e.assistant('read only answer')
        e.turnEnd('completed')
        return {}
      },
    })
    const result = await captureRun(() => runExec({
      profile: profile(), mode: 'bridge', prompt: 'inspect', permission: 'read-only', connect: async () => fake.connection,
    }))
    expect(result.code).toBe(0)
    const methods = fake.calls.map(([method]) => method)
    expect(methods.indexOf('session/set-permission')).toBeGreaterThanOrEqual(0)
    expect(methods.indexOf('session/set-permission')).toBeLessThan(methods.indexOf('session/query'))
    expect(fake.calls.find(([method]) => method === 'session/set-permission')).toEqual([
      'session/set-permission', { sessionId: sid, preset: 'read-only' },
    ])

    // A stock server that does not implement the verb fails clearly instead of silently
    // running in the default sandbox.
    const stock = fakeFor({
      'session/set-permission': async () => {
        throw Object.assign(new Error('unknown DeepSeek Harness SDK runtime method: session/set-permission'), { code: -32601 })
      },
    })
    const missing = await captureRun(() => runExec({
      profile: profile(), mode: 'stock', prompt: 'inspect', permission: 'read-only', connect: async () => stock.connection,
    }))
    expect(missing.code).toBe(1)
    expect(missing.err).toContain('--permission needs the dsh-tui bridge')
    expect(stock.calls.some(([method]) => method === 'session/query')).toBe(false)
  })

  it('fails closed on a denied approval even when the model completes politely', async () => {
    let sid = ''
    let fake!: Fake
    fake = fakeFor({
      'session/query': (params) => { sid = params.sessionId; return { kind: 'prompt', messageId: 'm1' } },
      'session/wait': async () => {
        const answer = await fake.request('approval/request', { toolName: 'bash', reason: 'run the test suite' })
        expect(answer).toEqual({ outcome: 'rejected' })
        const e = events(fake, () => sid)
        e.assistant('I could not run that command.')
        e.turnEnd('completed')
        return {}
      },
    })
    const denied = await captureRun(() => runExec({
      profile: profile(), mode: 'bridge', prompt: 'run tests', connect: async () => fake.connection,
    }))
    expect(denied.code).toBe(1)
    expect(denied.out).toBe('I could not run that command.\n')
    expect(denied.err).toContain('exec: approval denied: bash — run the test suite')
    expect(denied.err).toContain('unsafe action denied (pass --yes or --allow-unsafe to allow automatically)')

    // --allow-denied keeps the answer's success while still noting the denial.
    let allowedFake!: Fake
    allowedFake = fakeFor({
      'session/query': (params) => { sid = params.sessionId; return { kind: 'prompt', messageId: 'm1' } },
      'session/wait': async () => {
        await allowedFake.request('approval/request', { toolName: 'bash', reason: 'run the test suite' })
        const e = events(allowedFake, () => sid)
        e.assistant('done without it')
        e.turnEnd('completed')
        return {}
      },
    })
    const allowed = await captureRun(() => runExec({
      profile: profile(), mode: 'bridge', prompt: 'run tests', allowDenied: true, connect: async () => allowedFake.connection,
    }))
    expect(allowed.code).toBe(0)
    expect(allowed.err).toContain('exec: approval denied: bash')
    expect(allowed.err).not.toContain('unsafe action denied (pass --yes')
  })

  it('--yes auto-approves approval requests with allowed-once and stays quiet on success', async () => {
    let sid = ''
    let seen: unknown
    let fake!: Fake
    fake = fakeFor({
      'session/query': (params) => { sid = params.sessionId; return { kind: 'prompt', messageId: 'm1' } },
      'session/wait': async () => {
        seen = await fake.request('approval/request', { toolName: 'bash', reason: 'run the test suite' })
        const e = events(fake, () => sid)
        e.assistant('ran the tests')
        e.turnEnd('completed')
        return {}
      },
    })
    const result = await captureRun(() => runExec({
      profile: profile(), mode: 'bridge', prompt: 'run tests', yes: true, connect: async () => fake.connection,
    }))
    expect(seen).toEqual({ outcome: 'allowed-once' })
    expect(result.code).toBe(0)
    expect(result.out).toBe('ran the tests\n')
    expect(result.err).toBe('')
  })

  it('cancels user questions with a stderr notice and detects worker safety denials in tool results', async () => {
    let sid = ''
    let fake!: Fake
    fake = fakeFor({
      'session/query': (params) => { sid = params.sessionId; return { kind: 'prompt', messageId: 'm1' } },
      'session/wait': async () => {
        const answer = await fake.request('user-question/ask', { questions: [{ question: 'Which branch should I use?' }] })
        expect(answer).toEqual({ cancelled: true })
        const e = events(fake, () => sid)
        e.toolCall('scout', '{"question":"status"}')
        e.toolResult('scout', 'unsafe action denied (low confidence score) — Run git push', true)
        e.assistant('I could not push.')
        e.turnEnd('completed')
        return {}
      },
    })
    const result = await captureRun(() => runExec({
      profile: profile(), mode: 'bridge', prompt: 'push it', connect: async () => fake.connection,
    }))
    expect(result.code).toBe(1)
    expect(result.err).toContain('exec: user question cancelled: Which branch should I use?')
    expect(result.err).toContain('unsafe action denied (pass --yes or --allow-unsafe to allow automatically)')

    // A worker-progress notice naming the denial counts the same way.
    let noticeSid = ''
    let noticeFake!: Fake
    noticeFake = fakeFor({
      'session/query': (params) => { noticeSid = params.sessionId; return { kind: 'prompt', messageId: 'm1' } },
      'session/wait': async () => {
        const e = events(noticeFake, () => noticeSid)
        e.workerProgress({ phase: 'notice', message: 'unsafe action denied (screener) — shell rm -rf build' })
        e.assistant('finished without deleting')
        e.turnEnd('completed')
        return {}
      },
    })
    const notice = await captureRun(() => runExec({
      profile: profile(), mode: 'bridge', prompt: 'clean up', connect: async () => noticeFake.connection,
    }))
    expect(notice.code).toBe(1)
    expect(notice.err).toContain('unsafe action denied (pass --yes or --allow-unsafe to allow automatically)')
  })

  it('streams reasoning and tool progress to stderr only with --verbose / --show-thinking', async () => {
    let quietSid = ''
    let quiet!: Fake
    quiet = fakeFor({
      'session/query': (params) => { quietSid = params.sessionId; return { kind: 'prompt', messageId: 'm1' } },
      'session/wait': () => {
        const e = events(quiet, () => quietSid)
        e.stream({ type: 'reasoning-delta', text: 'hidden reasoning\n' })
        e.toolCall('read', '{"path":"src/a.ts"}')
        e.assistant('answer')
        e.turnEnd('completed')
        return {}
      },
    })
    const quietResult = await captureRun(() => runExec({
      profile: profile(), mode: 'bridge', prompt: 'q', connect: async () => quiet.connection,
    }))
    expect(quietResult.code).toBe(0)
    expect(quietResult.out).toBe('answer\n')
    expect(quietResult.err).toBe('')

    let verboseSid = ''
    let verbose!: Fake
    verbose = fakeFor({
      'session/query': (params) => { verboseSid = params.sessionId; return { kind: 'prompt', messageId: 'm1' } },
      'session/wait': () => {
        const e = events(verbose, () => verboseSid)
        e.stream({ type: 'reasoning-delta', text: 'weighing the parser\nsecond thought\n' })
        e.toolCall('read', '{"path":"src/a.ts"}')
        e.toolResult('read', 'file body')
        e.assistant('answer')
        e.turnEnd('completed')
        return {}
      },
    })
    const verboseResult = await captureRun(() => runExec({
      profile: profile(), mode: 'bridge', prompt: 'q', verbose: true, connect: async () => verbose.connection,
    }))
    expect(verboseResult.code).toBe(0)
    // stdout still holds only the answer.
    expect(verboseResult.out).toBe('answer\n')
    expect(verboseResult.err).toContain('exec: thinking: weighing the parser')
    expect(verboseResult.err).toContain('exec: thinking: second thought')
    expect(verboseResult.err).toContain('exec: tool read {"path":"src/a.ts"}')
    expect(verboseResult.err).toContain('exec: result ok read file body')

    // --show-thinking alone streams reasoning without tool lines.
    let thinkSid = ''
    let think!: Fake
    think = fakeFor({
      'session/query': (params) => { thinkSid = params.sessionId; return { kind: 'prompt', messageId: 'm1' } },
      'session/wait': () => {
        const e = events(think, () => thinkSid)
        e.stream({ type: 'reasoning-delta', text: 'quiet tools, loud thoughts\n' })
        e.toolCall('read', '{"path":"src/a.ts"}')
        e.assistant('answer')
        e.turnEnd('completed')
        return {}
      },
    })
    const thinkResult = await captureRun(() => runExec({
      profile: profile(), mode: 'bridge', prompt: 'q', showThinking: true, connect: async () => think.connection,
    }))
    expect(thinkResult.err).toContain('exec: thinking: quiet tools, loud thoughts')
    expect(thinkResult.err).not.toContain('exec: tool read')
  })

  it('prints session_id to stderr with --print-session-id without touching stdout', async () => {
    let sid = ''
    let fake!: Fake
    fake = fakeFor({
      'session/query': (params) => { sid = params.sessionId; return { kind: 'prompt', messageId: 'm1' } },
      'session/wait': () => {
        const e = events(fake, () => sid)
        e.assistant('ok')
        e.turnEnd('completed')
        return {}
      },
    })
    const result = await captureRun(() => runExec({
      profile: profile(), mode: 'bridge', prompt: 'hi', printSessionId: true, connect: async () => fake.connection,
    }))
    expect(result.code).toBe(0)
    expect(result.out).toBe('ok\n')
    expect(result.err).toBe(`session_id: ${sid}`)
    expect(sid.length).toBeGreaterThan(0)
  })

  it('treats a truncated finish as failure unless --allow-truncated is given', async () => {
    let sid = ''
    let fake!: Fake
    fake = fakeFor({
      'session/query': (params) => { sid = params.sessionId; return { kind: 'prompt', messageId: 'm1' } },
      'session/wait': () => {
        const e = events(fake, () => sid)
        e.assistant('partial answer')
        e.turnEnd('max-tokens')
        return {}
      },
    })
    const truncated = await captureRun(() => runExec({
      profile: profile(), mode: 'bridge', prompt: 'write a book', connect: async () => fake.connection,
    }))
    expect(truncated.code).toBe(1)
    expect(truncated.out).toBe('partial answer\n')
    expect(truncated.err).toContain('the answer was truncated (finish=max-tokens)')

    const allowed = await captureRun(() => runExec({
      profile: profile(), mode: 'bridge', prompt: 'write a book', allowTruncated: true, connect: async () => fake.connection,
    }))
    expect(allowed.code).toBe(0)
    expect(allowed.out).toBe('partial answer\n')
    expect(allowed.err).toBe('')
  })

  it('cancels and exits with the POSIX signal code on SIGINT, SIGTERM and SIGHUP', async () => {
    for (const [signal, expected] of [['SIGINT', 130], ['SIGTERM', 143], ['SIGHUP', 129]] as const) {
      let sid = ''
      let awake!: () => void
      const pending = new Promise<void>(resolve => { awake = resolve })
      let fake!: Fake
      fake = fakeFor({
        'session/query': (params) => { sid = params.sessionId; return { kind: 'prompt', messageId: 'm1' } },
        'session/wait': async () => { await pending },
      })
      const baseline = new Set(process.listeners(signal))
      const run = captureRun(() => runExec({
        profile: profile(), mode: 'bridge', prompt: 'slow', connect: async () => fake.connection,
      }))
      await vi.waitFor(() => { expect(fake.calls.some(([method]) => method === 'session/wait')).toBe(true) })
      // Deliver the signal only to the runner's own handler, not the test worker's.
      for (const listener of process.listeners(signal)) {
        if (!baseline.has(listener)) (listener as () => void)()
      }
      const result = await run
      awake()
      expect(result.code, signal).toBe(expected)
      expect(result.out, signal).toBe('')
      expect(result.err, signal).toContain(`exec: turn cancelled (${signal})`)
      expect(fake.calls.find(([method]) => method === 'session/cancel')?.[1], signal).toMatchObject({ sessionId: sid })
    }
  })

  it('cancels the turn and exits 124 when --timeout elapses', async () => {
    let sid = ''
    const never = new Promise<void>(() => {})
    let fake!: Fake
    fake = fakeFor({
      'session/query': (params) => { sid = params.sessionId; return { kind: 'prompt', messageId: 'm1' } },
      'session/wait': async () => { await never },
    })
    const result = await captureRun(() => runExec({
      profile: profile(), mode: 'bridge', prompt: 'slow', timeoutMs: 25, connect: async () => fake.connection,
    }))
    expect(result.code).toBe(124)
    expect(result.out).toBe('')
    expect(result.err).toContain('exec: timed out')
    expect(fake.calls.find(([method]) => method === 'session/cancel')?.[1]).toMatchObject({ sessionId: sid })
  })

  it('reports a dsh child exit before the turn completed and redacts secrets in errors', async () => {
    let fake!: Fake
    fake = fakeFor({
      'session/query': () => ({ kind: 'prompt', messageId: 'm1' }),
      'session/wait': async () => { throw new Error('boom with sk-secret-12345678 inside') },
    })
    const failed = await captureRun(() => runExec({
      profile: profile(), mode: 'bridge', prompt: 'hi', connect: async () => fake.connection,
    }))
    expect(failed.code).toBe(1)
    expect(failed.err).toContain('exec failed: boom with')
    expect(failed.err).not.toContain('sk-secret-12345678')

    // A child that dies mid-turn settles the wait through `onExit`.
    const dying = fakeFor({
      'session/query': () => ({ kind: 'prompt', messageId: 'm1' }),
      'session/wait': () => new Promise<void>(() => {}),
    })
    const run = captureRun(() => runExec({
      profile: profile(), mode: 'bridge', prompt: 'hi', connect: async () => dying.connection,
    }))
    await vi.waitFor(() => { expect(dying.calls.some(([method]) => method === 'session/wait')).toBe(true) })
    dying.exit({ code: 1, signal: null })
    const exited = await run
    expect(exited.code).toBe(1)
    expect(exited.out).toBe('')
    expect(exited.err).toContain('dsh child exited (code 1)')
  })

  it('reports a connect failure as exit 1 on stderr', async () => {
    const failed = await captureRun(() => runExec({
      profile: profile(), mode: 'bridge', prompt: 'hi',
      connect: async () => { throw new Error('cannot reach dsh') },
    }))
    expect(failed.code).toBe(1)
    expect(failed.out).toBe('')
    expect(failed.err).toBe('exec failed: cannot reach dsh')
  })

  it('sends validated images beside the text block', async () => {
    const dir = scratch()
    try {
      const pngPath = join(dir, 'shot.png')
      writeFileSync(pngPath, PNG_BYTES)
      const images = loadExecImages([pngPath])
      let sid = ''
      let fake!: Fake
      fake = fakeFor({
        'session/query': (params) => { sid = params.sessionId; return { kind: 'prompt', messageId: 'm1' } },
        'session/wait': () => {
          const e = events(fake, () => sid)
          e.assistant('saw the image')
          e.turnEnd('completed')
          return {}
        },
      })
      const result = await captureRun(() => runExec({
        profile: profile(), mode: 'bridge', prompt: 'describe it', images, connect: async () => fake.connection,
      }))
      expect(result.code).toBe(0)
      const blocks = (fake.calls.find(([method]) => method === 'session/query')?.[1] as { contentBlocks?: unknown[] }).contentBlocks
      expect(blocks).toEqual([
        { type: 'text', text: 'describe it' },
        { type: 'image', data: PNG_BYTES.toString('base64'), mimeType: 'image/png', name: 'shot.png' },
      ])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

// Type-level guard: the fake connection really is a Connection for `runExec`'s seam.
const _connectionTypeCheck: (connection: Connection) => Connection = connection => connection
void _connectionTypeCheck

// ---- output formats: json summary & bounded ndjson stream ------------------------------------ //

describe('dst exec --output-format json / ndjson (Wave 4B)', () => {
  const parseLines = (out: string): Array<Record<string, any>> =>
    out.split('\n').filter(line => line.length > 0).map(line => JSON.parse(line) as Record<string, any>)

  it('resolves --output-format and rejects conflicts or bad values', () => {
    expect(parseExecOutputFormat(undefined, false)).toBe('text')
    expect(parseExecOutputFormat(undefined, true)).toBe('ndjson')
    expect(parseExecOutputFormat('json', false)).toBe('json')
    expect(parseExecOutputFormat(' NDJSON ', false)).toBe('ndjson')
    expect(parseExecOutputFormat('ndjson', true)).toBe('ndjson')
    for (const raw of ['text', 'json']) {
      expect(() => parseExecOutputFormat(raw, true), raw).toThrow(ExecUsageError)
    }
    for (const raw of ['yaml', '', 'stream']) {
      expect(() => parseExecOutputFormat(raw, false), raw).toThrow(ExecUsageError)
    }
    expect(parseExecIncludeDeltas('ndjson', true)).toBe(true)
    expect(parseExecIncludeDeltas('ndjson', false)).toBe(false)
    expect(() => parseExecIncludeDeltas('text', true)).toThrow(ExecUsageError)
    expect(() => parseExecIncludeDeltas('json', true)).toThrow(ExecUsageError)
  })

  it('emits the ndjson session bookend, core commit-point events and a lossless final', async () => {
    let sid = ''
    let fake!: Fake
    fake = fakeFor({
      'session/query': (params) => { sid = params.sessionId; return { kind: 'prompt', messageId: 'm1' } },
      'session/wait': () => {
        const e = events(fake, () => sid)
        fake.notify('session.event', { sessionId: sid, event: { type: 'turn/start', data: { turn: 1 } } })
        fake.notify('session.event', { sessionId: sid, event: { type: 'step/start', data: { turn: 1, step: 1 } } })
        e.toolCall('read', '{"path":"src/a.ts"}')
        e.toolResult('read', 'file body', false, 'c1')
        fake.notify('session.event', {
          sessionId: sid,
          event: {
            type: 'assistant/message',
            data: {
              usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
              message: { content: [{ type: 'reasoning', thinking: 'thinking hard' }, { type: 'text', text: 'done' }] },
            },
          },
        })
        e.turnEnd('completed')
        return {}
      },
    })
    const result = await captureRun(() => runExec({
      profile: profile(), mode: 'bridge', prompt: 'hi', connect: async () => fake.connection,
      outputFormat: 'ndjson',
    }))
    expect(result.code).toBe(0)
    const lines = parseLines(result.out)
    for (const line of lines) expect(line.version).toBe(1)
    expect(lines.map(line => line.type)).toEqual([
      'session', 'turn_started', 'step_started', 'tool_call', 'tool_result',
      'thinking', 'text', 'step_completed', 'turn_completed', 'final',
    ])
    const session = lines[0]!
    expect(session).toMatchObject({
      sessionId: sid, profile: 'flare', provider: 'flare', model: 'local-model', effort: null, cwd: '/work', resumed: false,
    })
    expect(lines[1]).toMatchObject({ type: 'turn_started', turn: 1 })
    expect(lines[2]).toMatchObject({ type: 'step_started', turn: 1, step: 1 })
    expect(lines[3]).toMatchObject({ type: 'tool_call', callId: '', name: 'read', arguments: '{"path":"src/a.ts"}' })
    expect(lines[4]).toMatchObject({ type: 'tool_result', name: 'read', isError: false, output: 'file body' })
    expect(lines[5]).toMatchObject({ type: 'thinking', text: 'thinking hard' })
    expect(lines[6]).toMatchObject({ type: 'text', text: 'done' })
    expect(lines[7]).toMatchObject({ type: 'step_completed', usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 } })
    expect(lines[8]).toMatchObject({ type: 'turn_completed', turn: 1, reason: 'completed' })
    const final = lines[9]!
    expect(final).toMatchObject({
      type: 'final', version: 1, sessionId: sid, profile: 'flare', provider: 'flare', model: 'local-model',
      effort: null, cwd: '/work', resumed: false, status: 'ok', finishReason: 'completed', text: 'done',
      usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 }, toolCalls: 1, deniedApprovals: 0,
    })
    expect(typeof final.durationMs).toBe('number')
    expect(final.durationMs).toBeGreaterThanOrEqual(0)
    // Stderr stays quiet on a clean run even in ndjson mode.
    expect(result.err).toBe('')
  })

  it('streams reasoning_delta and text_delta only with --include-deltas', async () => {
    const runWith = async (includeDeltas: boolean): Promise<Array<Record<string, any>>> => {
      let sid = ''
      let fake!: Fake
      fake = fakeFor({
        'session/query': (params) => { sid = params.sessionId; return {} },
        'session/wait': () => {
          const e = events(fake, () => sid)
          e.stream({ type: 'reasoning-delta', text: 'hmm' })
          e.stream({ type: 'text-delta', text: 'hel' })
          e.stream({ type: 'text-delta', text: 'lo' })
          e.assistant('hello')
          e.turnEnd('completed')
          return {}
        },
      })
      const result = await captureRun(() => runExec({
        profile: profile(), mode: 'bridge', prompt: 'hi', connect: async () => fake.connection,
        outputFormat: 'ndjson', ...(includeDeltas ? { includeDeltas: true } : {}),
      }))
      expect(result.code).toBe(0)
      return parseLines(result.out)
    }
    const commit = await runWith(false)
    expect(commit.some(line => line.type === 'reasoning_delta' || line.type === 'text_delta')).toBe(false)
    const streamed = await runWith(true)
    // The streaming redactor holds the trailing word until it is safe (v0.6.4 H05), so the
    // text deltas flush as one safe chunk instead of `hel` + `lo`; both still land before
    // the committed `thinking`/`text` events.
    expect(streamed.filter(line => line.type === 'reasoning_delta' || line.type === 'text_delta')).toEqual([
      { type: 'reasoning_delta', version: 1, text: 'hmm' },
      { type: 'text_delta', version: 1, text: 'hello' },
    ])
    const types = streamed.map(line => line.type)
    expect(types.indexOf('reasoning_delta')).toBeLessThan(types.indexOf('text'))
    expect(types.indexOf('text_delta')).toBeLessThan(types.indexOf('text'))
  })

  it('redacts credentials split across --include-deltas chunks (H05)', async () => {
    let sid = ''
    let fake!: Fake
    fake = makeFakeConnection({
      'session/query': (params: any) => { sid = params.sessionId; return {} },
      'session/wait': () => {
        const e = events(fake, () => sid)
        // Codex's repro: the env secret arrives in two halves on both streams, and a token
        // shape is split mid-body across further chunks.
        e.stream({ type: 'reasoning-delta', text: 'TESTSECRET' })
        e.stream({ type: 'reasoning-delta', text: '0123456789' })
        e.stream({ type: 'text-delta', text: 'TESTSECRET' })
        e.stream({ type: 'text-delta', text: '0123456789' })
        e.stream({ type: 'text-delta', text: ' sk-abcdefghij' })
        e.stream({ type: 'text-delta', text: 'klmnop' })
        e.assistant('TESTSECRET0123456789 sk-abcdefghijklmnop', 'TESTSECRET0123456789')
        e.turnEnd('completed')
        return {}
      },
    }, { profile: { cwd: '/work', env: { TEST_API_KEY: 'TESTSECRET0123456789' } } })
    const result = await captureRun(() => runExec({
      profile: profile('/work', { TEST_API_KEY: 'TESTSECRET0123456789' }), mode: 'bridge', prompt: 'hi',
      connect: async () => fake.connection, outputFormat: 'ndjson', includeDeltas: true,
    }))
    expect(result.code).toBe(0)
    const lines = parseLines(result.out)
    const deltas = lines.filter(line => line.type === 'reasoning_delta' || line.type === 'text_delta')
    expect(deltas.length).toBeGreaterThan(0)
    for (const line of deltas) {
      const raw = JSON.stringify(line)
      for (const fragment of ['TESTSECRET', '0123456789', 'sk-abcdefgh', 'klmnop']) {
        expect(raw.includes(fragment), `${raw} leaked ${fragment}`).toBe(false)
      }
    }
    // Every held chunk flushes before the committed blocks supersede it.
    const types = lines.map(line => line.type)
    const lastDelta = types.reduce((last, type, index) => (
      type === 'reasoning_delta' || type === 'text_delta' ? index : last
    ), -1)
    expect(lastDelta).toBeGreaterThanOrEqual(0)
    expect(lastDelta).toBeLessThan(types.indexOf('thinking'))
    expect(lastDelta).toBeLessThan(types.indexOf('text'))
    expect(lastDelta).toBeLessThan(types.indexOf('step_completed'))
    // The streamed deltas carry the redacted text; the final answer stays lossless.
    const reasoning = deltas.filter(line => line.type === 'reasoning_delta').map(line => line.text).join('')
    const text = deltas.filter(line => line.type === 'text_delta').map(line => line.text).join('')
    expect(reasoning).toBe('[redacted]')
    expect(text).toBe('[redacted] [redacted]')
    const final = lines.find(line => line.type === 'final')!
    expect(final.text).toBe('TESTSECRET0123456789 sk-abcdefghijklmnop')
  })

  it('flushes buffered delta text on a timeout instead of dropping it (H05)', async () => {
    let sid = ''
    let fake!: Fake
    fake = fakeFor({
      'session/query': (params) => { sid = params.sessionId; return {} },
      'session/cancel': () => ({}),
      'session/wait': () => new Promise(() => {}),
    })
    const started = Date.now()
    const result = await captureRun(async () => {
      const run = runExec({
        profile: profile('/work', { TEST_API_KEY: 'TESTSECRET0123456789' }), mode: 'bridge', prompt: 'hi',
        connect: async () => fake.connection, outputFormat: 'ndjson', includeDeltas: true, timeoutMs: 120,
      })
      await vi.waitFor(() => { expect(sid).not.toBe('') }, { timeout: 2000 })
      events(fake, () => sid).stream({ type: 'text-delta', text: 'plain tail' })
      return await run
    })
    expect(result.code).toBe(124)
    expect(Date.now() - started).toBeLessThan(2000)
    const lines = parseLines(result.out)
    const textDeltas = lines.filter(line => line.type === 'text_delta')
    expect(textDeltas.map(line => line.text).join('')).toBe('plain tail')
  })

  it('bounds non-final fields at 8 KiB and lines at 32 KiB while final.text stays lossless', async () => {
    const hugeOutput = 'x'.repeat(100 * 1024)
    const hugeAnswer = 'y'.repeat(50 * 1024)
    let sid = ''
    let fake!: Fake
    fake = fakeFor({
      'session/query': (params) => { sid = params.sessionId; return {} },
      'session/wait': () => {
        const e = events(fake, () => sid)
        e.toolResult('shell', hugeOutput, false, 'c1')
        e.assistant(hugeAnswer)
        e.turnEnd('completed')
        return {}
      },
    })
    const result = await captureRun(() => runExec({
      profile: profile(), mode: 'bridge', prompt: 'hi', connect: async () => fake.connection, outputFormat: 'ndjson',
    }))
    expect(result.code).toBe(0)
    const rawLines = result.out.split('\n').filter(line => line.length > 0)
    const toolLine = rawLines.find(line => JSON.parse(line).type === 'tool_result')!
    expect(Buffer.byteLength(toolLine, 'utf8')).toBeLessThanOrEqual(MAX_EXEC_LINE_BYTES)
    const toolRecord = JSON.parse(toolLine) as Record<string, any>
    expect(toolRecord.truncated).toBe(true)
    expect(Buffer.byteLength(toolRecord.output, 'utf8')).toBeLessThanOrEqual(MAX_EXEC_FIELD_BYTES)
    expect(toolRecord.output.endsWith('…')).toBe(true)
    const finalLine = rawLines.find(line => JSON.parse(line).type === 'final')!
    const final = JSON.parse(finalLine) as Record<string, any>
    expect(final.text).toBe(hugeAnswer)
    expect(final.text.length).toBe(hugeAnswer.length)

    // The encoders enforce the depth cap and redact every non-final string.
    const nested: Record<string, any> = {}
    let cursor = nested
    for (let depth = 0; depth < MAX_EXEC_DEPTH + 4; depth += 1) {
      const next: Record<string, any> = {}
      cursor.child = next
      cursor = next
    }
    const encoded = JSON.parse(encodeExecEventLine({ type: 'probe', nested }, ['sk-secret-12345678'])) as Record<string, any>
    expect(encoded.truncated).toBe(true)
    expect(JSON.stringify(encoded)).toContain('[truncated: depth]')
    const redacted = JSON.parse(encodeExecEventLine({ type: 'tool_call', arguments: 'key sk-secret-12345678' }, ['sk-secret-12345678'])) as Record<string, any>
    expect(redacted.arguments).toBe('key [redacted]')
    expect(redacted.truncated).toBeUndefined()
    // A record right at the 32 KiB line cap is shrunk and marked truncated.
    const wide = Object.fromEntries(Array.from({ length: 40 }, (_value, index) => [`field${index}`, 'z'.repeat(MAX_EXEC_FIELD_BYTES)]))
    const shrunkLine = encodeExecEventLine({ type: 'wide', ...wide }, [])
    expect(Buffer.byteLength(shrunkLine, 'utf8')).toBeLessThanOrEqual(MAX_EXEC_LINE_BYTES)
    expect(JSON.parse(shrunkLine).truncated).toBe(true)
    // final.text is exempt; other final fields are still redacted and bounded.
    const finalLineOut = encodeExecFinalLine({
      type: 'final', text: `answer sk-secret-12345678 ${'q'.repeat(9000)}`, error: 'boom sk-secret-12345678',
    }, ['sk-secret-12345678'])
    const parsedFinal = JSON.parse(finalLineOut) as Record<string, any>
    expect(parsedFinal.text).toContain('sk-secret-12345678')
    expect(parsedFinal.error).toBe('boom [redacted]')
  })

  it('reports approval denials in ndjson and json, and honors --allow-denied', async () => {
    const scenario = async (allowDenied: boolean, outputFormat: 'ndjson' | 'json') => {
      let sid = ''
      let fake!: Fake
      fake = fakeFor({
        'session/query': (params) => { sid = params.sessionId; return {} },
        'session/wait': async () => {
          const decision = await fake.request('approval/request', { toolName: 'bash', reason: 'run the suite' })
          expect(decision).toEqual({ outcome: 'rejected' })
          const e = events(fake, () => sid)
          e.assistant('polite answer')
          e.turnEnd('completed')
          return {}
        },
      })
      return await captureRun(() => runExec({
        profile: profile(), mode: 'bridge', prompt: 'hi', connect: async () => fake.connection,
        outputFormat, ...(allowDenied ? { allowDenied: true } : {}),
      }))
    }

    const denied = await scenario(false, 'ndjson')
    expect(denied.code).toBe(1)
    const lines = parseLines(denied.out)
    expect(lines.some(line => line.type === 'approval_denied' && line.toolName === 'bash' && line.reason === 'run the suite')).toBe(true)
    const final = lines.find(line => line.type === 'final')!
    expect(final.status).toBe('denied')
    expect(final.text).toBe('polite answer')
    expect(final.deniedApprovals).toBe(1)
    const error = lines.at(-1)!
    expect(error).toMatchObject({ type: 'error', version: 1, code: 'denied', exitCode: 1 })
    expect(String(error.message)).toContain('unsafe action denied (pass --yes or --allow-unsafe to allow automatically)')

    const allowed = await scenario(true, 'ndjson')
    expect(allowed.code).toBe(0)
    expect(parseLines(allowed.out).some(line => line.type === 'error')).toBe(false)

    const deniedJson = await scenario(false, 'json')
    expect(deniedJson.code).toBe(1)
    const jsonLines = parseLines(deniedJson.out)
    expect(jsonLines).toHaveLength(1)
    expect(jsonLines[0]).toMatchObject({
      type: 'result', version: 1, status: 'denied', text: 'polite answer', deniedApprovals: 1,
      finishReason: 'completed', toolCalls: 0,
    })
    expect(jsonLines[0]!.error).toContain('unsafe action denied')
  })

  it('writes a single json result object with the summary fields, and status for truncation', async () => {
    let sid = ''
    let fake!: Fake
    fake = fakeFor({
      'session/query': (params) => { sid = params.sessionId; return {} },
      'session/wait': () => {
        const e = events(fake, () => sid)
        fake.notify('session.event', {
          sessionId: sid,
          event: {
            type: 'assistant/message',
            data: { message: { content: [{ type: 'text', text: 'the answer' }] } },
          },
        })
        fake.notify('session.query.completed', { sessionId: sid, finishReason: 'max-tokens' })
        return {}
      },
    })
    const truncated = await captureRun(() => runExec({
      profile: profile(), mode: 'bridge', prompt: 'hi', connect: async () => fake.connection,
      outputFormat: 'json', resumeId: 'abc123',
    }))
    expect(truncated.code).toBe(1)
    const parsed = parseLines(truncated.out)
    expect(parsed).toHaveLength(1)
    expect(parsed[0]).toMatchObject({
      type: 'result', version: 1, sessionId: 'abc123', profile: 'flare', provider: 'flare', model: 'local-model',
      effort: null, cwd: '/work', resumed: true, status: 'truncated', finishReason: 'max-tokens', text: 'the answer',
      usage: {}, toolCalls: 0, deniedApprovals: 0,
    })
    expect(typeof parsed[0]!.durationMs).toBe('number')
    expect(parsed[0]!.error).toContain('the answer was truncated')
  })

  it('fails closed on every non-complete finish reason instead of reporting ok (v0.6.4 M12)', async () => {
    const cases: Array<{ reason: string; status: string; message: string }> = [
      { reason: 'aborted', status: 'error', message: 'ended incomplete (finish=aborted)' },
      { reason: 'error', status: 'error', message: 'ended incomplete (finish=error)' },
      { reason: 'cancelled', status: 'error', message: 'ended incomplete (finish=cancelled)' },
      { reason: 'bogus_reason', status: 'error', message: 'ended incomplete (finish=bogus_reason)' },
      { reason: 'max_output_tokens', status: 'truncated', message: 'the answer was truncated' },
      { reason: 'content_filter', status: 'truncated', message: 'the answer was truncated' },
    ]
    for (const { reason, status, message } of cases) {
      let sid = ''
      let fake!: Fake
      fake = fakeFor({
        'session/query': (params) => { sid = params.sessionId; return {} },
        'session/wait': () => {
          fake.notify('session.event', {
            sessionId: sid,
            event: {
              type: 'assistant/message',
              data: { message: { content: [{ type: 'text', text: 'the answer' }] } },
            },
          })
          fake.notify('session.query.completed', { sessionId: sid, finishReason: reason })
          return {}
        },
      })
      const outcome = await captureRun(() => runExec({
        profile: profile(), mode: 'bridge', prompt: 'hi', connect: async () => fake.connection,
        outputFormat: 'json', resumeId: 'abc123',
      }))
      expect(outcome.code, reason).toBe(1)
      const parsed = parseLines(outcome.out)
      expect(parsed[0], reason).toMatchObject({ type: 'result', status, finishReason: reason })
      expect(parsed[0]!.error as string).toContain(message)
    }
  })

  it('writes a structured error object on pre-turn failures in json and ndjson', async () => {
    const jsonFail = await captureRun(() => runExec({
      profile: profile(), mode: 'bridge', prompt: 'hi', outputFormat: 'json',
      connect: async () => { throw new Error('cannot reach dsh') },
    }))
    expect(jsonFail.code).toBe(1)
    expect(parseLines(jsonFail.out)).toEqual([{
      type: 'error', version: 1, message: 'exec failed: cannot reach dsh', code: 'connect', exitCode: 1,
    }])

    const ndjsonFail = await captureRun(() => runExec({
      profile: profile(), mode: 'bridge', prompt: 'hi', outputFormat: 'ndjson',
      connect: async () => { throw new Error('cannot reach dsh') },
    }))
    expect(ndjsonFail.code).toBe(1)
    expect(parseLines(ndjsonFail.out)).toEqual([{
      type: 'error', version: 1, message: 'exec failed: cannot reach dsh', code: 'connect', exitCode: 1,
    }])
    // Redaction applies to the error record's message too.
    expect(execErrorRecord('leaked sk-secret-12345678', 1, 'x', { API_KEY: 'sk-secret-12345678' }).message)
      .toBe('leaked [redacted]')
  })

  it('maps Flare worker progress into fork_* / worker_* events and closes the fork on its tool result', async () => {
    let sid = ''
    let fake!: Fake
    fake = fakeFor({
      'session/query': (params) => { sid = params.sessionId; return {} },
      'session/wait': () => {
        const e = events(fake, () => sid)
        e.workerProgress({ callId: 'w1', kind: 'scout', phase: 'start', round: 0 })
        e.workerProgress({ callId: 'w1', kind: 'scout', phase: 'thinking', round: 1, thinking: true })
        e.workerProgress({ callId: 'w1', kind: 'scout', phase: 'reasoning', round: 1, text: 'pondering' })
        e.workerProgress({ callId: 'w1', kind: 'scout', phase: 'tool', round: 1, tool: 'shell', summary: 'ls', toolId: 7 })
        e.workerProgress({ callId: 'w1', kind: 'scout', phase: 'tool-done', round: 1, tool: 'shell', toolId: 7, durationMs: 12, exitCode: 0, isError: false })
        e.workerProgress({ callId: 'w1', kind: 'scout', phase: 'output', round: 1, tool: 'shell', text: 'a.txt' })
        e.workerProgress({ callId: 'w1', kind: 'scout', phase: 'nudge', round: 2, message: 'try again' })
        e.workerProgress({ callId: 'w1', kind: 'scout', phase: 'round', round: 2 })
        e.toolCall('scout', '{"question":"q"}')
        e.toolResult('scout', 'success: true\nSummary: done', false, 'w1')
        e.turnEnd('completed')
        return {}
      },
    })
    const result = await captureRun(() => runExec({
      profile: profile(), mode: 'bridge', prompt: 'hi', connect: async () => fake.connection, outputFormat: 'ndjson',
    }))
    expect(result.code).toBe(0)
    const lines = parseLines(result.out)
    const profileEvents = lines.filter(line => !['session', 'tool_call', 'tool_result', 'turn_completed', 'final'].includes(line.type))
    expect(profileEvents.map(line => line.type)).toEqual([
      'fork_started', 'worker_thinking', 'worker_reasoning', 'worker_tool_call', 'worker_tool_result',
      'worker_shell_output', 'warning', 'fork_completed',
    ])
    expect(profileEvents[0]).toMatchObject({ type: 'fork_started', forkId: 'w1', kind: 'scout', round: 0 })
    expect(profileEvents[1]).toMatchObject({ type: 'worker_thinking', forkId: 'w1', active: true })
    expect(profileEvents[2]).toMatchObject({ type: 'worker_reasoning', forkId: 'w1', tail: 'pondering' })
    expect(profileEvents[3]).toMatchObject({ type: 'worker_tool_call', forkId: 'w1', tool: 'shell', summary: 'ls', toolId: 7 })
    expect(profileEvents[4]).toMatchObject({ type: 'worker_tool_result', forkId: 'w1', tool: 'shell', toolId: 7, durationMs: 12, exitCode: 0, isError: false })
    expect(profileEvents[5]).toMatchObject({ type: 'worker_shell_output', forkId: 'w1', tool: 'shell', chunk: 'a.txt' })
    expect(profileEvents[6]).toMatchObject({ type: 'warning', source: 'worker_nudge', message: 'try again' })
    expect(profileEvents[7]).toMatchObject({ type: 'fork_completed', forkId: 'w1', kind: 'scout', succeeded: true })
  })

  it('maps DST subagent progress into subagent_* events without any Flare event names', async () => {
    let sid = ''
    // No `flare/*` verb advertised: the capability-first resolution picks the DST profile.
    let fake!: Fake
    fake = makeFakeConnection({
      'session/query': (params: any) => { sid = params.sessionId; return {} },
      'session/wait': () => {
        const notify = (params: Record<string, unknown>) => fake.notify('dsh-tui/subagent-progress', { sessionId: sid, ...params })
        notify({ childId: 'c1', runId: 'r1', provider: 'explorer', phase: 'start' })
        notify({ childId: 'c1', runId: 'r1', phase: 'step' })
        notify({ childId: 'c1', runId: 'r1', phase: 'tool', tool: 'read', summary: 'src/a.ts' })
        notify({ childId: 'c1', runId: 'r1', phase: 'tool-end', tool: 'read', failed: false })
        notify({ childId: 'c1', runId: 'r1', phase: 'end', stopReason: 'completed', durationMs: 42 })
        fake.notify('session.event', { sessionId: sid, event: { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } } })
        return {}
      },
    }, { profile: { cwd: '/work' }, methods: ['session/cancel', 'session/list'] })
    const result = await captureRun(() => runExec({
      profile: profile(), mode: 'bridge', prompt: 'hi', connect: async () => fake.connection, outputFormat: 'ndjson',
    }))
    expect(result.code).toBe(0)
    const lines = parseLines(result.out)
    const profileEvents = lines.filter(line => line.type.startsWith('subagent_') || line.type.startsWith('fork_') || line.type.startsWith('worker_'))
    expect(profileEvents.map(line => line.type)).toEqual([
      'subagent_started', 'subagent_tool_call', 'subagent_tool_result', 'subagent_completed',
    ])
    expect(profileEvents[0]).toMatchObject({ type: 'subagent_started', childId: 'c1', runId: 'r1', provider: 'explorer' })
    expect(profileEvents[1]).toMatchObject({ type: 'subagent_tool_call', childId: 'c1', tool: 'read', summary: 'src/a.ts' })
    expect(profileEvents[2]).toMatchObject({ type: 'subagent_tool_result', childId: 'c1', tool: 'read', failed: false })
    expect(profileEvents[3]).toMatchObject({ type: 'subagent_completed', childId: 'c1', stopReason: 'completed', durationMs: 42 })
  })


  it('reports timeout and signal aborts with their statuses and exit codes in json and ndjson', async () => {
    const never = new Promise<void>(() => {})
    const timedOut = async (outputFormat: 'json' | 'ndjson') => {
      let fake!: Fake
      fake = fakeFor({ 'session/query': () => ({}), 'session/wait': async () => { await never } })
      const result = await captureRun(() => runExec({
        profile: profile(), mode: 'bridge', prompt: 'slow', connect: async () => fake.connection,
        outputFormat, timeoutMs: 20,
      }))
      expect(result.code).toBe(124)
      return parseLines(result.out)
    }
    const jsonTimeout = await timedOut('json')
    expect(jsonTimeout).toEqual([expect.objectContaining({
      type: 'result', version: 1, status: 'timeout', text: '',
      error: expect.stringContaining('exec: timed out'),
    })])
    const ndjsonTimeout = await timedOut('ndjson')
    expect(ndjsonTimeout.find(line => line.type === 'final')).toMatchObject({ type: 'final', version: 1, status: 'timeout', text: '' })
    expect(ndjsonTimeout.at(-1)).toMatchObject({ type: 'error', version: 1, code: 'timeout', exitCode: 124 })

    // SIGTERM mid-turn: exit 143, status aborted, final + error records in ndjson.
    let sid = ''
    let awake!: () => void
    const pending = new Promise<void>(resolve => { awake = resolve })
    let fake!: Fake
    fake = fakeFor({
      'session/query': (params) => { sid = params.sessionId; return {} },
      'session/wait': async () => { await pending },
    })
    const baseline = new Set(process.listeners('SIGTERM'))
    const run = captureRun(() => runExec({
      profile: profile(), mode: 'bridge', prompt: 'slow', connect: async () => fake.connection, outputFormat: 'ndjson',
    }))
    await vi.waitFor(() => { expect(fake.calls.some(([method]) => method === 'session/wait')).toBe(true) })
    for (const listener of process.listeners('SIGTERM')) {
      if (!baseline.has(listener)) (listener as () => void)()
    }
    const aborted = await run
    awake()
    expect(aborted.code).toBe(143)
    const lines = parseLines(aborted.out)
    expect(lines.find(line => line.type === 'final')).toMatchObject({ status: 'aborted', version: 1 })
    expect(lines.at(-1)).toMatchObject({ type: 'error', code: 'aborted', exitCode: 143 })
    expect(lines.at(-1)!.message).toBe('exec: turn cancelled (SIGTERM)')
  })

  it('keeps profile-specific ndjson event names out of the core exec runner', () => {
    const source = readFileSync(new URL('../src/commands/exec.ts', import.meta.url), 'utf8')
    const code = source.replace(/\/\*[\s\S]*?\*\//g, '').split('\n').map(line => line.replace(/(^|[^:])\/\/.*$/, '$1')).join('\n')
    // `dsh-tui/worker-progress` itself is read by the core for its denial notice; the
    // profile-only event names and the subagent channel never appear here.
    for (const literal of ['subagent-progress', 'fork_started', 'fork_completed', 'worker_tool_call', 'worker_thinking', 'worker_shell_output', 'subagent_started', 'subagent_tool_call', 'dsh-tui/subagent']) {
      expect(code, literal).not.toContain(literal)
    }
  })
})

// ---- native structured outputs (`--output-json` / `--output-schema` / `--output-lark`) ---------- //

describe('dst exec native structured output flags (Wave 4B)', () => {
  const parseLines = (out: string): Array<Record<string, any>> =>
    out.split('\n').filter(line => line.length > 0).map(line => JSON.parse(line) as Record<string, any>)

  it('validates exclusive flags, stdin contention, size, emptiness and JSON-object schemas', async () => {
    const dir = scratch()
    try {
      const schemaPath = join(dir, 'schema.json')
      writeFileSync(schemaPath, '{"type":"object","properties":{"answer":{"type":"string"}},"required":["answer"]}')
      const grammarPath = join(dir, 'answer.lark')
      writeFileSync(grammarPath, 'start: /[a-z]+/\n')

      // None of the flags: no format at all.
      expect(await loadExecAnswerFormat({ flags: {} })).toBeUndefined()
      // `--output-json` is the bare JSON-object mode.
      expect(await loadExecAnswerFormat({ flags: { outputJson: true } })).toEqual({ kind: 'json_object' })
      // `--output-schema <path>`: the schema text (trimmed) with its kind.
      expect(await loadExecAnswerFormat({ flags: { outputSchema: schemaPath } })).toEqual({
        kind: 'json_schema',
        schema: '{"type":"object","properties":{"answer":{"type":"string"}},"required":["answer"]}',
      })
      // `--output-schema -` reads stdin.
      expect(await loadExecAnswerFormat({ flags: { outputSchema: '-' }, readStdin: async () => '{"type":"object"}\n' })).toEqual({
        kind: 'json_schema', schema: '{"type":"object"}',
      })
      // `--output-lark <path>`: the grammar content verbatim.
      expect(await loadExecAnswerFormat({ flags: { outputLark: grammarPath } })).toEqual({
        kind: 'lark', grammar: 'start: /[a-z]+/\n',
      })

      // More than one structured-output flag is a conflict.
      for (const flags of [
        { outputJson: true, outputSchema: schemaPath },
        { outputJson: true, outputLark: grammarPath },
        { outputSchema: schemaPath, outputLark: grammarPath },
        { outputJson: true, outputSchema: schemaPath, outputLark: grammarPath },
      ]) {
        expect(() => assertExecAnswerFormatExclusive(flags)).toThrow(ExecUsageError)
        await expect(loadExecAnswerFormat({ flags })).rejects.toThrow(/choose only one of --output-json, --output-schema/)
      }

      // `--output-schema -` beside a stdin prompt is refused before either is read.
      expect(promptReadsStdin({ words: ['-'], stdinTty: true })).toBe(true)
      expect(promptReadsStdin({ words: [], stdinTty: false })).toBe(true)
      expect(promptReadsStdin({ words: ['hello'], stdinTty: false })).toBe(false)
      expect(promptReadsStdin({ words: [], promptFile: schemaPath, stdinTty: false })).toBe(false)
      expect(() => assertExecOutputSchemaStdinFree({ outputSchema: '-' }, { words: ['-'], stdinTty: true })).toThrow(/reads stdin/)
      expect(() => assertExecOutputSchemaStdinFree({ outputSchema: '-' }, { words: [], stdinTty: false })).toThrow(/reads stdin/)
      expect(() => assertExecOutputSchemaStdinFree({ outputSchema: '-' }, { words: ['hello'], stdinTty: false })).not.toThrow()
      expect(() => assertExecOutputSchemaStdinFree({ outputSchema: schemaPath }, { words: ['-'], stdinTty: true })).not.toThrow()

      // Invalid JSON, a non-object schema, an empty file, a missing file and an oversized
      // input are all usage errors (exit 2 upstream, before `dsh` spawns).
      const badJson = join(dir, 'bad.json')
      writeFileSync(badJson, '{not json')
      await expect(loadExecAnswerFormat({ flags: { outputSchema: badJson } })).rejects.toThrow(/must be valid JSON/)
      for (const [name, content] of [['array.json', '[1,2]'], ['scalar.json', '"text"'], ['null.json', 'null']] as const) {
        const file = join(dir, name)
        writeFileSync(file, content)
        await expect(loadExecAnswerFormat({ flags: { outputSchema: file } }), name).rejects.toThrow(/must be a JSON object/)
      }
      const blank = join(dir, 'blank.json')
      writeFileSync(blank, '   \n')
      await expect(loadExecAnswerFormat({ flags: { outputSchema: blank } })).rejects.toThrow(/is empty/)
      await expect(loadExecAnswerFormat({ flags: { outputSchema: join(dir, 'missing.json') } })).rejects.toThrow(/--output-schema/)
      await expect(loadExecAnswerFormat({ flags: { outputSchema: '-' }, readStdin: async () => '   ' })).rejects.toThrow(/--output-schema - is empty/)
      await expect(loadExecAnswerFormat({ flags: { outputLark: join(dir, 'missing.lark') } })).rejects.toThrow(/--output-lark/)
      await expect(loadExecAnswerFormat({ flags: { outputLark: blank } })).rejects.toThrow(/--output-lark .* is empty/)

      const huge = join(dir, 'huge.json')
      writeFileSync(huge, '{"type":"object"')
      truncateSync(huge, MAX_EXEC_ANSWER_FORMAT_BYTES + 1)
      await expect(loadExecAnswerFormat({ flags: { outputSchema: huge } })).rejects.toThrow(new RegExp(String(MAX_EXEC_ANSWER_FORMAT_BYTES)))
      await expect(loadExecAnswerFormat({
        flags: { outputSchema: '-' },
        readStdin: async () => `{"pad":"${'x'.repeat(MAX_EXEC_ANSWER_FORMAT_BYTES)}"}`,
      })).rejects.toThrow(new RegExp(String(MAX_EXEC_ANSWER_FORMAT_BYTES)))
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  /** A Flare-profile fake connection that advertises `flare/set-answer-format`. */
  function formatFake(handlers: Record<string, (params: any) => unknown>): Fake {
    return makeFakeConnection(handlers, {
      profile: { cwd: '/work' },
      methods: [...FLARE_BRIDGE_METHODS, FLARE_ANSWER_FORMAT_METHOD],
    })
  }

  it('applies the format through flare/set-answer-format before session/query', async () => {
    const order: string[] = []
    let sid = ''
    let fake!: Fake
    const formats: unknown[] = []
    fake = formatFake({
      [FLARE_ANSWER_FORMAT_METHOD]: (params) => { order.push('set-answer-format'); formats.push(params.format); return { format: params.format } },
      'session/query': (params) => { order.push('session/query'); sid = params.sessionId; return { kind: 'prompt' } },
      'session/wait': () => {
        const e = events(fake, () => sid)
        e.assistant('{"answer":"ok"}')
        e.turnEnd('completed')
        return {}
      },
    })
    const result = await captureRun(() => runExec({
      profile: profile(), mode: 'bridge', prompt: 'answer in json',
      answerFormat: { kind: 'json_object' }, connect: async () => fake.connection,
    }))
    expect(result.code).toBe(0)
    expect(result.out).toBe('{"answer":"ok"}\n')
    expect(result.err).toBe('')
    // The format RPC runs before the prompt, for the same session the query names.
    expect(order).toEqual(['set-answer-format', 'session/query'])
    expect(fake.calls.find(([method]) => method === FLARE_ANSWER_FORMAT_METHOD)).toEqual([
      FLARE_ANSWER_FORMAT_METHOD, { sessionId: sid, format: { kind: 'json_object' } },
    ])
    expect(formats).toEqual([{ kind: 'json_object' }])

    // A schema and a lark grammar ride the same verb with their own payloads.
    const payloads: unknown[] = []
    const second = formatFake({
      [FLARE_ANSWER_FORMAT_METHOD]: (params) => { payloads.push(params.format); return { format: params.format } },
      'session/query': (params) => { sid = params.sessionId; return { kind: 'prompt' } },
      'session/wait': () => {
        second.notify('session.event', { sessionId: sid, event: { type: 'turn/end', data: { reason: { kind: 'completed' } } } })
        return {}
      },
    })
    const schemaRun = await captureRun(() => runExec({
      profile: profile(), mode: 'bridge', prompt: 'schema', answerFormat: { kind: 'json_schema', schema: '{"type":"object"}' },
      connect: async () => second.connection,
    }))
    expect(schemaRun.code).toBe(0)
    expect(payloads).toEqual([{ kind: 'json_schema', schema: '{"type":"object"}' }])
    const third = formatFake({
      [FLARE_ANSWER_FORMAT_METHOD]: (params) => { payloads.push(params.format); return { format: params.format } },
      'session/query': (params) => { sid = params.sessionId; return { kind: 'prompt' } },
      'session/wait': () => {
        third.notify('session.event', { sessionId: sid, event: { type: 'turn/end', data: { reason: { kind: 'completed' } } } })
        return {}
      },
    })
    const larkRun = await captureRun(() => runExec({
      profile: profile(), mode: 'bridge', prompt: 'lark', answerFormat: { kind: 'lark', grammar: 'start: "x"' },
      connect: async () => third.connection,
    }))
    expect(larkRun.code).toBe(0)
    expect(payloads[1]).toEqual({ kind: 'lark', grammar: 'start: "x"' })
  })

  it('fails closed with exit 2 on a bridge that does not advertise flare/set-answer-format', async () => {
    // The default fake advertises no `flare/set-answer-format`: fail before a session exists.
    const plain = fakeFor({ 'session/query': () => ({ kind: 'prompt' }) })
    const text = await captureRun(() => runExec({
      profile: profile(), mode: 'bridge', prompt: 'hello', answerFormat: { kind: 'json_object' },
      connect: async () => plain.connection,
    }))
    expect(text.code).toBe(2)
    expect(text.out).toBe('')
    expect(text.err).toContain('require a profile supporting native answer constraints')
    expect(text.err).toContain('-p flare')
    expect(plain.calls).toEqual([])

    // A stock server has no bridge capabilities at all: same fail-closed exit 2.
    const stock = fakeFor({})
    ;(stock.connection as unknown as { capabilities: unknown }).capabilities = {}
    const stockRun = await captureRun(() => runExec({
      profile: { ...profile(), dshProfile: 'dsh-tui' }, mode: 'stock', prompt: 'hello',
      answerFormat: { kind: 'json_schema', schema: '{"type":"object"}' }, connect: async () => stock.connection,
    }))
    expect(stockRun.code).toBe(2)
    expect(stock.calls).toEqual([])

    // With `--output-format json`/`ndjson` the failure still writes a structured error to stdout.
    const jsonFake = fakeFor({})
    const jsonRun = await captureRun(() => runExec({
      profile: profile(), mode: 'bridge', prompt: 'hello', outputFormat: 'json',
      answerFormat: { kind: 'json_object' }, connect: async () => jsonFake.connection,
    }))
    expect(jsonRun.code).toBe(2)
    expect(JSON.parse(jsonRun.out.trim())).toMatchObject({
      type: 'error', version: 1, code: 'answer_format', exitCode: 2,
    })
    expect(JSON.parse(jsonRun.out.trim()).message).toContain('native answer constraints')

    const ndjsonFake = fakeFor({})
    const ndjsonRun = await captureRun(() => runExec({
      profile: profile(), mode: 'bridge', prompt: 'hello', outputFormat: 'ndjson',
      answerFormat: { kind: 'json_object' }, connect: async () => ndjsonFake.connection,
    }))
    expect(ndjsonRun.code).toBe(2)
    expect(parseLines(ndjsonRun.out)).toEqual([
      expect.objectContaining({ type: 'error', version: 1, code: 'answer_format', exitCode: 2 }),
    ])
  })

  it('reports a failed flare/set-answer-format call as exit 1 and never sends the prompt', async () => {
    const failing = formatFake({
      [FLARE_ANSWER_FORMAT_METHOD]: () => { throw new Error('unknown answer format kind') },
      'session/query': () => ({ kind: 'prompt' }),
    })
    const result = await captureRun(() => runExec({
      profile: profile(), mode: 'bridge', prompt: 'hello', answerFormat: { kind: 'json_object' },
      connect: async () => failing.connection,
    }))
    expect(result.code).toBe(1)
    expect(result.out).toBe('')
    expect(result.err).toContain('cannot apply the answer format (json_object)')
    expect(failing.calls.some(([method]) => method === 'session/query')).toBe(false)
  })
})

// ---- kahawai audit follow-ups (exec/CLI group) ---------------------------------------------------- //

describe('dst exec audit follow-ups (exec/CLI group)', () => {
  const parseLines = (out: string): Array<Record<string, any>> =>
    out.split('\n').filter(line => line.length > 0).map(line => JSON.parse(line) as Record<string, any>)

  it('never treats a successful tool result or content phase mentioning "unsafe action denied" as a denial (H1)', async () => {
    let sid = ''
    let fake!: Fake
    fake = fakeFor({
      'session/query': (params) => { sid = params.sessionId; return { kind: 'prompt' } },
      'session/wait': () => {
        const e = events(fake, () => sid)
        e.toolCall('read', '{"path":"safety.js"}')
        // A successful read of a file whose prose happens to contain the phrase.
        e.toolResult('read', 'const message = "unsafe action denied (low confidence)"', false, 'c1')
        e.workerProgress({ callId: 'w1', kind: 'scout', phase: 'start', round: 0 })
        // A worker shell's stdout (phase `output`) and the model's own reasoning are content.
        e.workerProgress({ callId: 'w1', kind: 'scout', phase: 'output', round: 1, tool: 'shell', text: 'unsafe action denied' })
        e.workerProgress({ callId: 'w1', kind: 'scout', phase: 'thinking', round: 1, thinking: true, reasoningTail: 'unsafe action denied' })
        e.workerProgress({ callId: 'w1', kind: 'scout', phase: 'reasoning', round: 1, text: 'unsafe action denied' })
        e.assistant('all good')
        e.turnEnd('completed')
        return {}
      },
    })
    const result = await captureRun(() => runExec({
      profile: profile(), mode: 'bridge', prompt: 'read it', outputFormat: 'json', connect: async () => fake.connection,
    }))
    expect(result.code).toBe(0)
    const summary = parseLines(result.out)[0]!
    expect(summary).toMatchObject({ type: 'result', status: 'ok', deniedApprovals: 0, text: 'all good' })
    expect(result.err).not.toContain('unsafe action denied (pass')
  })

  it('counts one denied approval and its failed worker tool result once (H1)', async () => {
    let sid = ''
    let fake!: Fake
    fake = fakeFor({
      'session/query': (params) => { sid = params.sessionId; return { kind: 'prompt' } },
      'session/wait': async () => {
        const answer = await fake.request('approval/request', {
          toolName: 'flare_shell', callId: 'w1', reason: 'low score · command: rm -rf build',
        })
        expect(answer).toEqual({ outcome: 'rejected' })
        const e = events(fake, () => sid)
        e.toolCall('shell', '{"command":"rm -rf build"}')
        e.toolResult('shell', 'unsafe action denied (low confidence score) — Run rm -rf build', true, 'w1')
        e.assistant('stopped')
        e.turnEnd('completed')
        return {}
      },
    })
    const result = await captureRun(() => runExec({
      profile: profile(), mode: 'bridge', prompt: 'clean', outputFormat: 'json', connect: async () => fake.connection,
    }))
    expect(result.code).toBe(1)
    const summary = parseLines(result.out)[0]!
    expect(summary).toMatchObject({ type: 'result', status: 'denied', deniedApprovals: 1 })
    expect(String(summary.error)).toContain('unsafe action denied (pass --yes')
  })

  it('redacts inherited process.env secrets in a pre-turn json error record (H2)', async () => {
    const secret = 'RAW_UNPREFIXED_SECRET_XYZ_99887766'
    const previous = process.env.DEEPSEEK_API_KEY
    process.env.DEEPSEEK_API_KEY = secret
    try {
      const fake = fakeFor({
        'session/resume': (params: any) => { throw new Error(`no session ${params.sessionId}`) },
        'session/query': () => ({ kind: 'prompt' }),
      })
      const result = await captureRun(() => runExec({
        profile: { ...profile(), env: {} }, mode: 'bridge', prompt: 'hi', resumeId: `bad-${secret}`,
        outputFormat: 'json', connect: async () => fake.connection,
      }))
      expect(result.code).toBe(1)
      expect(result.out).not.toContain(secret)
      const record = parseLines(result.out)[0]!
      expect(record).toMatchObject({ type: 'error', version: 1, exitCode: 1 })
      expect(String(record.message)).toContain('[redacted]')
      expect(result.err).not.toContain(secret)
    } finally {
      if (previous === undefined) delete process.env.DEEPSEEK_API_KEY
      else process.env.DEEPSEEK_API_KEY = previous
    }
  })

  it('registers signal handlers before session setup and aborts cleanly on a signal during --resume (M2)', async () => {
    const intBaseline = new Set(process.listeners('SIGINT'))
    let listenersDuringResume = -1
    let fake!: Fake
    fake = fakeFor({
      'session/resume': () => {
        listenersDuringResume = [...process.listeners('SIGINT')].filter(listener => !intBaseline.has(listener)).length
        return {}
      },
      'session/query': () => ({ kind: 'prompt' }),
      'session/wait': () => {
        fake.notify('session.event', { sessionId: 'sess-1', event: { type: 'turn/end', data: { reason: { kind: 'completed' } } } })
        return {}
      },
    })
    const ok = await captureRun(() => runExec({
      profile: profile(), mode: 'bridge', prompt: 'hi', resumeId: 'sess-1', connect: async () => fake.connection,
    }))
    expect(ok.code).toBe(0)
    // The handler was installed while `session/resume` was in flight, and removed after.
    expect(listenersDuringResume).toBe(1)
    expect([...process.listeners('SIGINT')].filter(listener => !intBaseline.has(listener))).toHaveLength(0)

    // A SIGTERM during the pending `session/resume` aborts setup: exit 143, no session/query,
    // and the connection is closed (which stops the child and removes the overlay).
    const termBaseline = new Set(process.listeners('SIGTERM'))
    let wake!: () => void
    const resumePending = new Promise<void>(resolve => { wake = resolve })
    let resumeRequested = false
    let fake2!: Fake
    fake2 = fakeFor({
      'session/resume': async () => { resumeRequested = true; await resumePending; return {} },
      'session/query': () => ({ kind: 'prompt' }),
    })
    let closed = false
    const connection2 = fake2.connection as unknown as { close: () => Promise<void> }
    const originalClose = connection2.close
    connection2.close = async () => { closed = true; await originalClose() }
    const run = captureRun(() => runExec({
      profile: profile(), mode: 'bridge', prompt: 'hi', resumeId: 'sess-2', connect: async () => fake2.connection,
    }))
    await vi.waitFor(() => { expect(resumeRequested).toBe(true) })
    for (const listener of process.listeners('SIGTERM')) {
      if (!termBaseline.has(listener)) (listener as () => void)()
    }
    wake()
    const aborted = await run
    expect(aborted.code).toBe(143)
    expect(aborted.err).toContain('exec: turn cancelled (SIGTERM)')
    expect(fake2.calls.some(([method]) => method === 'session/query')).toBe(false)
    expect(closed).toBe(true)
    expect([...process.listeners('SIGTERM')].filter(listener => !termBaseline.has(listener))).toHaveLength(0)
  })

  it('strips the internal approval payload marker from the stderr denial notice (L2)', async () => {
    const reason = 'low score · command: rm -rf build\n⚑flare-action:v1 {"kind":"shell_command","command":"rm -rf build","cwd":"/work"}'
    let sid = ''
    let fake!: Fake
    fake = fakeFor({
      'session/query': (params) => { sid = params.sessionId; return { kind: 'prompt' } },
      'session/wait': async () => {
        await fake.request('approval/request', { toolName: 'flare_shell', callId: 'w1', reason })
        const e = events(fake, () => sid)
        e.assistant('stopped')
        e.turnEnd('completed')
        return {}
      },
    })
    const result = await captureRun(() => runExec({
      profile: profile(), mode: 'bridge', prompt: 'clean', allowDenied: true, connect: async () => fake.connection,
    }))
    expect(result.err).toContain('exec: approval denied: flare_shell — low score · command: rm -rf build')
    expect(result.err).not.toContain('⚑flare-action')
    expect(result.err).not.toContain('"cwd"')
  })

  it('redacts object keys and keeps encoded lines within 32 KiB including the newline (L3)', () => {
    const keyed = JSON.parse(encodeExecEventLine({ type: 'probe', map: { 'sk-secret-12345678': 'value' } }, ['sk-secret-12345678'])) as Record<string, any>
    expect(keyed.map).toEqual({ '[redacted]': 'value' })
    expect(keyed.truncated).toBeUndefined()

    /** A record whose encoded JSON is exactly `total` ASCII bytes (fields kept under the 8 KiB cap). */
    const recordOfSize = (total: number): Record<string, unknown> => {
      const names = ['a', 'b', 'c', 'd', 'e']
      const empty: Record<string, unknown> = { type: 'probe', version: 1 }
      for (const name of names) empty[name] = ''
      let remaining = total - JSON.stringify(empty).length
      const fields: Record<string, unknown> = { type: 'probe' }
      for (const name of names) {
        const take = Math.max(0, Math.min(remaining, 7000))
        fields[name] = 'a'.repeat(take)
        remaining -= take
      }
      expect(remaining).toBe(0)
      return fields
    }
    // Exactly 32 KiB before the newline: one byte over the wire cap, so it must give way.
    const atCap = encodeExecEventLine(recordOfSize(MAX_EXEC_LINE_BYTES), [])
    expect(Buffer.byteLength(atCap, 'utf8') + 1).toBeLessThanOrEqual(MAX_EXEC_LINE_BYTES)
    expect(JSON.parse(atCap).truncated).toBe(true)
    // One byte under: the line plus its newline is exactly the cap and passes untouched.
    const underCap = encodeExecEventLine(recordOfSize(MAX_EXEC_LINE_BYTES - 1), [])
    expect(Buffer.byteLength(underCap, 'utf8') + 1).toBe(MAX_EXEC_LINE_BYTES)
    expect(JSON.parse(underCap).truncated).toBeUndefined()
  })

  it('emits worker_thinking only on active-state transitions while keeping throttled reasoning tails (L3)', async () => {
    let sid = ''
    let fake!: Fake
    fake = fakeFor({
      'session/query': (params) => { sid = params.sessionId; return {} },
      'session/wait': () => {
        const e = events(fake, () => sid)
        e.workerProgress({ callId: 'w1', kind: 'scout', phase: 'start', round: 0 })
        e.workerProgress({ callId: 'w1', kind: 'scout', phase: 'thinking', round: 1, thinking: true, reasoningTail: 'pondering' })
        e.workerProgress({ callId: 'w1', kind: 'scout', phase: 'thinking', round: 1, thinking: true, reasoningTail: 'pondering more' })
        e.workerProgress({ callId: 'w1', kind: 'scout', phase: 'reasoning', round: 1, text: 'more thought' })
        e.workerProgress({ callId: 'w1', kind: 'scout', phase: 'thinking', round: 1, thinking: false, reasoningTail: '' })
        e.workerProgress({ callId: 'w1', kind: 'scout', phase: 'thinking', round: 1, thinking: false, reasoningTail: '' })
        e.workerProgress({ callId: 'w1', kind: 'scout', phase: 'thinking', round: 2, thinking: true, reasoningTail: 'again' })
        e.toolCall('scout', '{"question":"q"}')
        e.toolResult('scout', 'success: true\nSummary: done', false, 'w1')
        e.turnEnd('completed')
        return {}
      },
    })
    const result = await captureRun(() => runExec({
      profile: profile(), mode: 'bridge', prompt: 'hi', outputFormat: 'ndjson', connect: async () => fake.connection,
    }))
    expect(result.code).toBe(0)
    const lines = parseLines(result.out)
    expect(lines.filter(line => line.type === 'worker_thinking').map(line => line.active)).toEqual([true, false, true])
    expect(lines.filter(line => line.type === 'worker_reasoning')).toHaveLength(1)
  })
})

// ---- resumed working-directory verification (v0.6.4 H04) --------------------------------------- //

describe('dst exec resumed working directory verification (v0.6.4 H04)', () => {
  /** A fake connection whose resumed session starts in `/checkout-a`, with a scripted profile cwd. */
  function resumedFake(overrides: Record<string, (params: any) => unknown> = {}, options: { cwd?: string; sessionId?: string } = {}) {
    const sessionId = options.sessionId ?? 'sess-a'
    let fake!: Fake
    fake = makeFakeConnection({
      'session/resume': () => ({}),
      'session/working-directory/get': () => ({ cwd: '/checkout-a' }),
      'session/query': () => ({ kind: 'prompt' }),
      'session/wait': () => {
        const e = events(fake, () => sessionId)
        e.assistant('done')
        e.turnEnd('completed')
        return {}
      },
      ...overrides,
    }, { profile: { cwd: options.cwd ?? '/checkout-a' } })
    return fake
  }

  it('fails closed without session/query when an explicit --cwd conflicts and set is unsupported', async () => {
    const handlers = {
      'session/working-directory/set': () => {
        throw Object.assign(new Error('unknown method session/working-directory/set'), { code: -32601 })
      },
    }
    const textFake = resumedFake(handlers, { cwd: '/checkout-b' })
    let closed = false
    const connection = textFake.connection as unknown as { close: () => Promise<void> }
    const originalClose = connection.close
    connection.close = async () => { closed = true; await originalClose() }
    const result = await captureRun(() => runExec({
      profile: profile('/checkout-b'), mode: 'bridge', prompt: 'write a file',
      resumeId: 'sess-a', explicitCwd: true, connect: async () => textFake.connection,
    }))
    expect(result.code).toBe(1)
    expect(result.err).toContain('/checkout-a')
    expect(result.err).toContain('/checkout-b')
    expect(result.out).toBe('')
    expect(textFake.calls.some(([method]) => method === 'session/query')).toBe(false)
    expect(closed).toBe(true)
    expect(textFake.calls.some(([method]) => method === 'session/working-directory/set')).toBe(true)

    // The same failure in json mode emits a structured error object on stdout.
    const jsonFake = resumedFake(handlers, { cwd: '/checkout-b' })
    const json = await captureRun(() => runExec({
      profile: profile('/checkout-b'), mode: 'bridge', prompt: 'write a file', outputFormat: 'json',
      resumeId: 'sess-a', explicitCwd: true, connect: async () => jsonFake.connection,
    }))
    expect(json.code).toBe(1)
    const record = JSON.parse(json.out.trim()) as Record<string, any>
    expect(record.type).toBe('error')
    expect(record.exitCode).toBe(1)
    expect(record.code).toBe('cwd')
    expect(record.message).toContain('/checkout-a')
    expect(record.message).toContain('/checkout-b')
    expect(jsonFake.calls.some(([method]) => method === 'session/query')).toBe(false)
  })

  it('moves and verifies the resumed session when set succeeds, reporting the new cwd', async () => {
    let live = '/checkout-a'
    let setParams: unknown
    const fake = resumedFake({
      'session/working-directory/get': () => ({ cwd: live }),
      'session/working-directory/set': (params: any) => {
        setParams = params
        live = params.path
        return { cwd: params.path }
      },
    }, { cwd: '/checkout-b' })
    const result = await captureRun(() => runExec({
      profile: profile('/checkout-b'), mode: 'bridge', prompt: 'write a file',
      resumeId: 'sess-a', explicitCwd: true, connect: async () => fake.connection,
    }))
    expect(result.code).toBe(0)
    expect(result.out).toBe('done\n')
    expect(setParams).toEqual({ sessionId: 'sess-a', path: '/checkout-b' })
    expect(fake.calls.some(([method]) => method === 'session/query')).toBe(true)

    // The json result reports the verified directory, never the stale one.
    let live2 = '/checkout-a'
    const fake2 = resumedFake({
      'session/working-directory/get': () => ({ cwd: live2 }),
      'session/working-directory/set': (params: any) => { live2 = params.path; return { cwd: params.path } },
    }, { cwd: '/checkout-b' })
    const json = await captureRun(() => runExec({
      profile: profile('/checkout-b'), mode: 'bridge', prompt: 'write a file', outputFormat: 'json',
      resumeId: 'sess-a', explicitCwd: true, connect: async () => fake2.connection,
    }))
    expect(json.code).toBe(0)
    expect((JSON.parse(json.out.trim()) as Record<string, any>).cwd).toBe('/checkout-b')
  })

  it('reports the verified session directory when no explicit --cwd was passed', async () => {
    const fake = resumedFake({}, { cwd: '/launched-from-b' })
    const json = await captureRun(() => runExec({
      profile: profile('/launched-from-b'), mode: 'bridge', prompt: 'follow up', outputFormat: 'json',
      resumeId: 'sess-a', connect: async () => fake.connection,
    }))
    expect(json.code).toBe(0)
    const record = JSON.parse(json.out.trim()) as Record<string, any>
    expect(record.type).toBe('result')
    expect(record.cwd).toBe('/checkout-a')
    expect(record.resumed).toBe(true)
    // Launched from another directory with no explicit --cwd: nothing to switch, just report truth.
    expect(fake.calls.some(([method]) => method === 'session/working-directory/set')).toBe(false)

    const ndjsonFake = resumedFake({}, { cwd: '/launched-from-b' })
    const ndjson = await captureRun(() => runExec({
      profile: profile('/launched-from-b'), mode: 'bridge', prompt: 'follow up', outputFormat: 'ndjson',
      resumeId: 'sess-a', connect: async () => ndjsonFake.connection,
    }))
    expect(ndjson.code).toBe(0)
    const lines = ndjson.out.split('\n').filter(line => line.length > 0).map(line => JSON.parse(line) as Record<string, any>)
    expect(lines.find(line => line.type === 'session')?.cwd).toBe('/checkout-a')
    expect(lines.find(line => line.type === 'final')?.cwd).toBe('/checkout-a')
    expect(ndjsonFake.calls.some(([method]) => method === 'session/working-directory/set')).toBe(false)
  })

  it('treats a matching explicit --cwd as verified without a set call', async () => {
    const fake = resumedFake({ 'session/working-directory/get': () => ({ cwd: '/checkout-b' }) }, { cwd: '/checkout-b/' })
    const result = await captureRun(() => runExec({
      profile: profile('/checkout-b/'), mode: 'bridge', prompt: 'write a file',
      resumeId: 'sess-a', explicitCwd: true, connect: async () => fake.connection,
    }))
    expect(result.code).toBe(0)
    expect(result.out).toBe('done\n')
    expect(fake.calls.some(([method]) => method === 'session/working-directory/set')).toBe(false)
  })

  it('always re-reads the session directory after set and fails closed when the echo is a lie (v0.6.5 N14)', async () => {
    // The fake echoes the requested path from `session/working-directory/set` without ever
    // moving the session: `get` keeps answering `/checkout-a`. Trusting the `set` response
    // would dispatch the prompt in A while reporting B.
    const fake = resumedFake({
      'session/working-directory/get': () => ({ cwd: '/checkout-a' }),
      'session/working-directory/set': (params: any) => ({
        sessionId: params.sessionId, previousCwd: '/checkout-a', cwd: params.path,
      }),
    }, { cwd: '/checkout-b' })
    const result = await captureRun(() => runExec({
      profile: profile('/checkout-b'), mode: 'bridge', prompt: 'write a file', outputFormat: 'json',
      resumeId: 'sess-a', explicitCwd: true, connect: async () => fake.connection,
    }))
    expect(result.code).toBe(1)
    const record = JSON.parse(result.out.trim()) as Record<string, any>
    expect(record.type).toBe('error')
    expect(record.exitCode).toBe(1)
    expect(record.code).toBe('cwd')
    expect(record.message).toContain('/checkout-a')
    expect(record.message).toContain('/checkout-b')
    // The independent post-set read happened and nothing was dispatched.
    const methods = fake.calls.map(([method]) => method)
    const setIndex = methods.indexOf('session/working-directory/set')
    expect(setIndex).toBeGreaterThan(-1)
    expect(methods.lastIndexOf('session/working-directory/get')).toBeGreaterThan(setIndex)
    expect(methods).not.toContain('session/query')
  })
})

// ---- boot deadline, signals and query abort (v0.6.4 M04/M05/L04) ------------------------------- //

describe('dst exec boot deadline, signals and query abort (v0.6.4 M04/M05/L04)', () => {
  const jsonLines = (out: string): Array<Record<string, any>> =>
    out.split('\n').filter(line => line.length > 0).map(line => JSON.parse(line) as Record<string, any>)

  it('caps --timeout below the signed 32-bit timer ceiling', () => {
    expect(MAX_EXEC_TIMEOUT_MS).toBe(2_147_483_647)
    expect(parseExecTimeout('596h')).toBe(2_145_600_000)
    expect(parseExecTimeout('2147483647ms')).toBe(MAX_EXEC_TIMEOUT_MS)
    // 600h overflows Node's timer field (fires in 1 ms) and used to exit 124 at once.
    expect(() => parseExecTimeout('600h')).toThrow(ExecUsageError)
    expect(() => parseExecTimeout('600h')).toThrow(/Node timer limit/)
    expect(() => parseExecTimeout('2147483648ms')).toThrow(ExecUsageError)
  })

  it('arms --timeout before connect() and emits a structured timeout error when boot hangs', async () => {
    for (const outputFormat of ['json', 'ndjson'] as const) {
      let connectSignal: AbortSignal | undefined
      const started = Date.now()
      const result = await captureRun(() => runExec({
        profile: profile(), mode: 'bridge', prompt: 'hello', timeoutMs: 60, outputFormat,
        connect: (options) => {
          connectSignal = options.signal
          return new Promise<Connection>((_, reject) => {
            options.signal?.addEventListener('abort', () => { reject(new Error('connect was aborted')) }, { once: true })
          })
        },
      }))
      expect(Date.now() - started, outputFormat).toBeLessThan(2000)
      expect(connectSignal?.aborted, outputFormat).toBe(true)
      expect(result.code, outputFormat).toBe(124)
      expect(jsonLines(result.out), outputFormat).toEqual([expect.objectContaining({
        type: 'error', version: 1, code: 'timeout', exitCode: 124,
        message: expect.stringContaining('exec: timed out'),
      })])
    }
  })

  it('aborts a pending connect() on SIGTERM and emits structured json instead of exiting the process', async () => {
    const baseline = new Set(process.listeners('SIGTERM'))
    let connectSignal: AbortSignal | undefined
    const running = captureRun(() => runExec({
      profile: profile(), mode: 'bridge', prompt: 'hello', outputFormat: 'json',
      connect: (options) => {
        connectSignal = options.signal
        return new Promise<Connection>((_, reject) => {
          options.signal?.addEventListener('abort', () => { reject(new Error('connect was aborted')) }, { once: true })
        })
      },
    }))
    await vi.waitFor(() => { expect(connectSignal).toBeDefined() })
    for (const listener of process.listeners('SIGTERM')) {
      if (!baseline.has(listener)) (listener as () => void)()
    }
    const result = await running
    expect(connectSignal?.aborted).toBe(true)
    expect(result.code).toBe(143)
    expect(result.err).toContain('exec: turn cancelled (SIGTERM)')
    expect(jsonLines(result.out)).toEqual([expect.objectContaining({
      type: 'error', version: 1, code: 'aborted', exitCode: 143,
      message: 'exec: turn cancelled (SIGTERM)',
    })])
  })

  it('times out a session/query that never resolves after session/cancel acknowledges it', async () => {
    const fake = fakeFor({
      'session/query': () => new Promise<never>(() => {}),
      'session/cancel': () => ({}),
    })
    const started = Date.now()
    const result = await captureRun(() => runExec({
      profile: profile(), mode: 'bridge', prompt: 'slow', outputFormat: 'json', timeoutMs: 30,
      connect: async () => fake.connection,
    }))
    expect(Date.now() - started).toBeLessThan(500)
    expect(result.code).toBe(124)
    expect(fake.calls.some(([method]) => method === 'session/cancel')).toBe(true)
    const record = JSON.parse(result.out.trim()) as Record<string, any>
    expect(record).toMatchObject({ type: 'result', version: 1, status: 'timeout', text: '' })
    expect(record.error).toContain('exec: timed out')
  })
})


describe('dst exec CI guardrails: --max-turns and tool filters (Piece #10)', () => {
  const jsonLines = (out: string): Array<Record<string, any>> =>
    out.split('\n').filter(line => line.length > 0).map(line => JSON.parse(line) as Record<string, any>)

  it('validates --max-turns as a positive integer and parses/rejects tool lists', () => {
    expect(parseExecMaxTurns('1')).toBe(1)
    expect(parseExecMaxTurns(' 42 ')).toBe(42)
    for (const bad of ['0', '-1', '1.5', 'abc', '', '  ', '99999999999999999999']) {
      expect(() => parseExecMaxTurns(bad), bad).toThrow(ExecUsageError)
      expect(() => parseExecMaxTurns(bad), bad).toThrow(/--max-turns needs a positive integer/)
    }
    expect(parseExecToolList('scout, audit,scout', '--tools')).toEqual(['scout', 'audit'])
    expect(parseExecToolList(['read,write', 'scout'], '--tools')).toEqual(['read', 'write', 'scout'])
    expect(parseExecToolList(undefined, '--tools')).toBeUndefined()
    for (const bad of ['', ' ', ',', 'scout,', ',audit', 'scout,,audit', 'bad tool']) {
      expect(() => parseExecToolList(bad, '--tools'), bad).toThrow(ExecUsageError)
    }
    expect(() => parseExecToolList([], '--tools')).toThrow(ExecUsageError)
    // allow and allow\deny are compatible; a non-empty allow fully removed by deny is not.
    expect(() => assertExecToolFilter(['scout', 'audit'], ['modify'])).not.toThrow()
    expect(() => assertExecToolFilter(['scout', 'audit'], ['audit'])).not.toThrow()
    expect(() => assertExecToolFilter(undefined, ['modify'])).not.toThrow()
    expect(() => assertExecToolFilter(['scout'], ['scout'])).toThrow(/contradictory tool filter/)
    expect(() => assertExecToolFilter(['scout', 'audit'], ['scout', 'audit'])).toThrow(/contradictory tool filter/)
  })

  it('cancels a runaway assistant-message loop at the --max-turns cap and reports max_turns', async () => {
    const runScenario = async (extra: Record<string, unknown>) => {
      let sid = ''
      let cancels = 0
      let fake!: Fake
      fake = fakeFor({
        'session/query': (params) => { sid = params.sessionId; return { kind: 'prompt' } },
        'session/cancel': () => { cancels += 1; return {} },
        'session/wait': () => {
          const e = events(fake, () => sid)
          e.assistant('round one')
          e.assistant('round two')
          e.assistant('round three')
          e.turnEnd('completed')
          return {}
        },
      })
      const result = await captureRun(() => runExec({
        profile: profile(), mode: 'bridge', prompt: 'loop forever', connect: async () => fake.connection,
        ...extra,
      } as Parameters<typeof runExec>[0]))
      return { result, cancels, fake }
    }

    const capped = await runScenario({ maxTurns: 2 })
    expect(capped.result.code).toBe(1)
    expect(capped.result.out).toBe('round two\n')
    expect(capped.result.err).toContain('--max-turns 2 reached at round 3')
    expect(capped.cancels).toBeGreaterThanOrEqual(1)
    expect(capped.fake.calls.filter(([method]) => method === 'session/query')).toHaveLength(1)

    const json = await runScenario({ maxTurns: 2, outputFormat: 'json' })
    expect(json.result.code).toBe(1)
    const record = jsonLines(json.result.out)[0]!
    expect(record).toMatchObject({
      type: 'result', version: 1, status: 'max_turns', finishReason: null, text: 'round two',
    })
    expect(record.error).toContain('--max-turns 2')

    const allowed = await runScenario({ maxTurns: 2, allowTruncated: true })
    expect(allowed.result.code).toBe(0)
    expect(allowed.result.out).toBe('round two\n')
    expect(allowed.result.err).toContain('--max-turns 2')

    const allowedJson = await runScenario({ maxTurns: 2, allowTruncated: true, outputFormat: 'json' })
    const allowedRecord = jsonLines(allowedJson.result.out)[0]!
    expect(allowedRecord).toMatchObject({ type: 'result', status: 'max_turns', text: 'round two' })
    expect('error' in allowedRecord).toBe(false)

    // Exactly n rounds and a completed turn is success, not an off-by-one cap.
    const exact = await captureRun(async () => {
      let sid = ''
      let fake!: Fake
      fake = fakeFor({
        'session/query': (params) => { sid = params.sessionId; return {} },
        'session/wait': () => {
          const e = events(fake, () => sid)
          e.assistant('one')
          e.assistant('two')
          e.turnEnd('completed')
          return {}
        },
      })
      return await runExec({
        profile: profile(), mode: 'bridge', prompt: 'two steps', maxTurns: 2, connect: async () => fake.connection,
      })
    })
    expect(exact.code).toBe(0)
    expect(exact.out).toBe('two\n')
  })

  it('cancels when DSH attempts a step beyond --max-turns (step/start event path)', async () => {
    let sid = ''
    let cancels = 0
    let fake!: Fake
    fake = fakeFor({
      'session/query': (params) => { sid = params.sessionId; return {} },
      'session/cancel': () => { cancels += 1; return {} },
      'session/wait': () => {
        const e = events(fake, () => sid)
        const step = (n: number) => fake.notify('session.event', {
          sessionId: sid, event: { type: 'step/start', data: { turn: 1, step: n } },
        })
        step(1)
        e.assistant('step one')
        e.toolCall('scout', '{}')
        e.toolResult('scout', 'ok')
        step(2)
        e.assistant('step two')
        e.toolCall('scout', '{}')
        e.toolResult('scout', 'ok')
        step(3)
        return {}
      },
    })
    const result = await captureRun(() => runExec({
      profile: profile(), mode: 'bridge', prompt: 'loop tools', maxTurns: 2, connect: async () => fake.connection,
    }))
    expect(result.code).toBe(1)
    expect(result.out).toBe('step two\n')
    expect(result.err).toContain('--max-turns 2 reached at round 3')
    expect(cancels).toBeGreaterThanOrEqual(1)
  })

  it('applies --tools/--disallowed-tools through session/tool-filter before session/query', async () => {
    let sid = ''
    let filteredParams: any
    let fake!: Fake
    fake = makeFakeConnection({
      'session/query': (params) => { sid = params.sessionId; return {} },
      'session/tool-filter': (params) => {
        filteredParams = params
        return { tools: ['scout', 'audit'], available: ['scout', 'audit', 'modify'] }
      },
      'session/wait': () => {
        const e = events(fake, () => sid)
        e.assistant('read-only audit complete')
        e.turnEnd('completed')
        return {}
      },
    }, { profile: { cwd: '/work' }, methods: [...FLARE_BRIDGE_METHODS, 'session/tool-filter'] })
    const result = await captureRun(() => runExec({
      profile: profile(), mode: 'bridge', prompt: 'audit', tools: ['scout', 'audit'], disallowedTools: ['modify'],
      connect: async () => fake.connection,
    }))
    expect(result.code).toBe(0)
    expect(result.out).toBe('read-only audit complete\n')
    expect(result.err).toBe('')
    expect(filteredParams).toEqual({ sessionId: sid, allow: ['scout', 'audit'], deny: ['modify'] })
    const methods = fake.calls.map(([method]) => method)
    // The filter was called first; the query came after it.
    expect(methods.indexOf('session/tool-filter')).toBeLessThan(methods.indexOf('session/query'))
  })

  it('fails closed before querying when tool filtering is unsupported, stock, or rejected', async () => {
    // Bridge without session/tool-filter advertised.
    const noCapability = fakeFor({
      'session/query': () => { throw new Error('query must not run') },
      'session/wait': () => ({}),
    })
    const unsupported = await captureRun(() => runExec({
      profile: profile(), mode: 'bridge', prompt: 'hi', tools: ['scout'], connect: async () => noCapability.connection,
    }))
    expect(unsupported.code).toBe(2)
    expect(unsupported.out).toBe('')
    expect(unsupported.err).toContain('session/tool-filter')
    expect(noCapability.calls.some(([method]) => method === 'session/query')).toBe(false)

    // Stock server: rejected before connect even runs.
    let connected = false
    const stock = await captureRun(() => runExec({
      profile: profile(), mode: 'stock', prompt: 'hi', disallowedTools: ['modify'],
      connect: async () => { connected = true; return noCapability.connection },
    }))
    expect(stock.code).toBe(2)
    expect(stock.err).toContain('stock sdk-jsonrpc-server cannot enforce tool filters')
    expect(connected).toBe(false)

    // Bridge rejects an unknown/contradictory filter: exit 2, no query, structured error.
    const rejecting = makeFakeConnection({
      'session/tool-filter': () => { throw new Error('session/tool-filter allow names unknown tool "bogus"') },
      'session/query': () => { throw new Error('query must not run') },
    }, { profile: { cwd: '/work' }, methods: [...FLARE_BRIDGE_METHODS, 'session/tool-filter'] })
    const rejected = await captureRun(() => runExec({
      profile: profile(), mode: 'bridge', prompt: 'hi', outputFormat: 'json', tools: ['bogus'],
      connect: async () => rejecting.connection,
    }))
    expect(rejected.code).toBe(2)
    const errorRecord = jsonLines(rejected.out)[0]!
    expect(errorRecord).toMatchObject({ type: 'error', version: 1, exitCode: 2, code: 'tool_filter' })
    expect(String(errorRecord.message)).toContain('unknown tool "bogus"')
    expect(rejected.err).toContain('cannot enforce tool filter')
    expect(rejecting.calls.some(([method]) => method === 'session/query')).toBe(false)
  })

  it('reports a resolved worktree on stderr and never deletes its directory', async () => {
    const dir = scratch()
    mkdirSync(dir, { recursive: true })
    const marker = join(dir, 'agent-edit.txt')
    writeFileSync(marker, 'keep me\n')
    try {
      let sid = ''
      let fake!: Fake
      fake = fakeFor({
        'session/query': (params) => { sid = params.sessionId; return {} },
        'session/wait': () => {
          const e = events(fake, () => sid)
          e.assistant('worktree answer')
          e.turnEnd('completed')
          return {}
        },
      })
      const result = await captureRun(() => runExec({
        profile: profile(dir), mode: 'bridge', prompt: 'hi',
        worktree: { path: dir, branch: 'dst/keep', name: 'keep', repoRoot: '/repo', reused: false },
        connect: async () => fake.connection,
      }))
      expect(result.code).toBe(0)
      expect(result.out).toBe('worktree answer\n')
      expect(result.err).toContain(`worktree created ${dir}`)
      expect(result.err).toContain('branch dst/keep')
      expect(existsSync(marker)).toBe(true)
      expect(readFileSync(marker, 'utf8')).toBe('keep me\n')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

// ---- hardening bundle (stdout errors, C1 escaping, TTY sanitization, repeated SIGINT) ------- //

describe('dst exec hardening bundle', () => {
  function answeringFake(text: string): Fake {
    let sid = ''
    let fake!: Fake
    fake = fakeFor({
      'session/query': (params) => { sid = params.sessionId; return {} },
      'session/wait': () => {
        const e = events(fake, () => sid)
        e.assistant(text)
        e.turnEnd('completed')
        return {}
      },
    })
    return fake
  }

  it('fails the run on stdout write errors (callback error, stream error, sync throw)', async () => {
    const runWithSpy = async (
      impl: (chunk: string | Uint8Array, cb: (error?: Error | null) => void) => boolean,
    ): Promise<{ code: number; err: string; written: string }> => {
      const written: string[] = []
      const err: string[] = []
      const errorSpy = vi.spyOn(console, 'error').mockImplementation((...parts: unknown[]) => {
        err.push(parts.map(String).join(' '))
      })
      const writeSpy = vi.spyOn(process.stdout, 'write').mockImplementation(((chunk: string | Uint8Array, encodingOrCallback?: unknown, maybeCallback?: unknown) => {
        written.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'))
        const callback = typeof encodingOrCallback === 'function' ? encodingOrCallback : maybeCallback
        return impl(chunk, callback as (error?: Error | null) => void)
      }) as unknown as typeof process.stdout.write)
      try {
        const code = await runExec({
          profile: profile(), mode: 'bridge', prompt: 'hi', connect: async () => answeringFake('hello').connection,
        })
        return { code, err: err.join('\n'), written: written.join('') }
      } finally {
        writeSpy.mockRestore()
        errorSpy.mockRestore()
      }
    }

    // Asynchronous write callback error (the shape Node delivers for EPIPE/ENOSPC).
    const callbackError = await runWithSpy((_chunk, callback) => {
      setTimeout(() => { callback(Object.assign(new Error('write EPIPE'), { code: 'EPIPE' })) }, 10)
      return false
    })
    expect(callbackError.code).toBe(1)
    expect(callbackError.written).toBe('hello\n')
    expect(callbackError.err).toContain('exec: failed to write stdout')
    expect(callbackError.err).toContain('EPIPE')

    // A buffered write (`true`) whose asynchronous `error` event arrives before its callback.
    const streamError = await runWithSpy((_chunk, callback) => {
      setTimeout(() => {
        const error = Object.assign(new Error('write ENOSPC'), { code: 'ENOSPC' })
        process.stdout.emit('error', error)
        // The write callback arrives after the error event: the error must settle the write.
        queueMicrotask(() => { callback(error) })
      }, 10)
      return true
    })
    expect(streamError.code).toBe(1)
    expect(streamError.err).toContain('exec: failed to write stdout')
    expect(streamError.err).toContain('ENOSPC')

    // A buffered write whose stream closes before the callback is invoked.
    const streamClosed = await runWithSpy(() => {
      setTimeout(() => { process.stdout.emit('close') }, 10)
      return true
    })
    expect(streamClosed.code).toBe(1)
    expect(streamClosed.err).toContain('exec: failed to write stdout')
    expect(streamClosed.err).toContain('closed')

    // A synchronous throw from write().
    const syncThrow = await runWithSpy(() => {
      throw Object.assign(new Error('write EIO'), { code: 'EIO' })
    })
    expect(syncThrow.code).toBe(1)
    expect(syncThrow.err).toContain('exec: failed to write stdout')
    expect(syncThrow.err).toContain('EIO')

    // An injected async writeOut rejection is latched the same way.
    const err: string[] = []
    const errorSpy = vi.spyOn(console, 'error').mockImplementation((...parts: unknown[]) => { err.push(parts.map(String).join(' ')) })
    try {
      const code = await runExec({
        profile: profile(), mode: 'bridge', prompt: 'hi', connect: async () => answeringFake('hello').connection,
        writeOut: async () => { throw Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }) },
      })
      expect(code).toBe(1)
      expect(err.join('\n')).toContain('exec: failed to write stdout')
    } finally {
      errorSpy.mockRestore()
    }
  })

  it('escapes DEL and C1 controls in JSON and NDJSON stdout records', async () => {
    const controls = 'a\u007fb\u0080c\u009bd\u009fe'
    const encoded = safeJsonStringify({ text: controls })
    expect(encoded).not.toMatch(/[\u007f-\u009f]/)
    expect(encoded).toContain('\\u007f')
    expect(encoded).toContain('\\u0080')
    expect(encoded).toContain('\\u009b')
    expect(encoded).toContain('\\u009f')
    expect(JSON.parse(encoded)).toEqual({ text: controls })

    const eventLine = encodeExecEventLine({ type: 'text', text: controls }, [])
    expect(eventLine).not.toMatch(/[\u007f-\u009f]/)
    expect(eventLine).toContain('\\u007f')
    expect(eventLine).toContain('\\u009b')
    expect(JSON.parse(eventLine).text).toBe(controls)
    const finalLine = encodeExecFinalLine({ type: 'final', text: controls }, [])
    expect(finalLine).not.toMatch(/[\u007f-\u009f]/)
    expect(finalLine).toContain('\\u009f')
    expect(JSON.parse(finalLine).text).toBe(controls)

    for (const format of ['json', 'ndjson'] as const) {
      const result = await captureRun(() => runExec({
        profile: profile(), mode: 'bridge', prompt: 'hi', outputFormat: format,
        connect: async () => answeringFake(controls).connection,
      }))
      expect(result.code, format).toBe(0)
      expect(result.out, format).not.toMatch(/[\u007f-\u009f]/)
      for (const line of result.out.split('\n').filter(line => line.length > 0)) {
        const parsed = JSON.parse(line) as Record<string, unknown>
        if (format === 'json' || parsed.type === 'final') expect(parsed.text).toBe(controls)
      }
    }
  })

  it('sanitizes ANSI/C1 text output on a TTY but keeps piped output verbatim', async () => {
    const raw = '\x1b[31mred\x1b[0m \x1b]0;title\x07osc \x9b31mcsi\x9c \x7fdel\u0085\nline2'
    const tty = await captureRun(() => runExec({
      profile: profile(), mode: 'bridge', prompt: 'hi', stdoutIsTTY: true,
      connect: async () => answeringFake(raw).connection,
    }))
    expect(tty.code).toBe(0)
    expect(tty.out).toBe('red osc csi del\nline2\n')
    expect(tty.out).not.toMatch(/[\x1b\x7f-\x9f]/)

    const piped = await captureRun(() => runExec({
      profile: profile(), mode: 'bridge', prompt: 'hi', stdoutIsTTY: false,
      connect: async () => answeringFake(raw).connection,
    }))
    expect(piped.code).toBe(0)
    expect(piped.out).toBe(`${raw}\n`)
    expect(piped.out).toContain('\x1b[31m')
    expect(piped.out).toContain('\x7f')

    // Without the test seam, `process.stdout.isTTY === true` selects the same sanitization.
    const descriptor = Object.getOwnPropertyDescriptor(process.stdout, 'isTTY')
    if (descriptor === undefined || descriptor.configurable === true) {
      Object.defineProperty(process.stdout, 'isTTY', { value: true, configurable: true, writable: true })
      try {
        const byProcess = await captureRun(() => runExec({
          profile: profile(), mode: 'bridge', prompt: 'hi',
          connect: async () => answeringFake(raw).connection,
        }))
        expect(byProcess.out).toBe('red osc csi del\nline2\n')
      } finally {
        if (descriptor === undefined) delete (process.stdout as { isTTY?: unknown }).isTTY
        else Object.defineProperty(process.stdout, 'isTTY', descriptor)
      }
    }
  })

  it('force-exits 130 on a second SIGINT while graceful teardown is still in flight', async () => {
    let releaseCancel!: () => void
    const cancelGate = new Promise<void>(resolve => { releaseCancel = resolve })
    let sid = ''
    let fake!: Fake
    fake = fakeFor({
      'session/query': (params) => { sid = params.sessionId; return {} },
      'session/cancel': () => cancelGate,
      'session/wait': () => new Promise<void>(() => {}),
    })
    const baseline = new Set(process.listeners('SIGINT'))
    const exits: number[] = []
    const run = captureRun(() => runExec({
      profile: profile(), mode: 'bridge', prompt: 'slow', connect: async () => fake.connection,
      exit: (code: number) => { exits.push(code) },
    }))
    await vi.waitFor(() => { expect(fake.calls.some(([method]) => method === 'session/wait')).toBe(true) })
    const runnerListeners = process.listeners('SIGINT').filter(listener => !baseline.has(listener))
    expect(runnerListeners.length).toBeGreaterThan(0)
    // First SIGINT: graceful cancel, no forced exit yet.
    ;(runnerListeners[0] as () => void)()
    await vi.waitFor(() => { expect(fake.calls.some(([method]) => method === 'session/cancel')).toBe(true) })
    expect(exits).toEqual([])
    // Second SIGINT while `session/cancel` is still pending: force-exit 130 promptly.
    ;(runnerListeners[0] as () => void)()
    expect(exits).toEqual([130])
    releaseCancel()
    const result = await run
    expect(result.code).toBe(130)
    expect(result.err).toContain('forced exit (SIGINT)')
    expect(result.err).toContain('turn cancelled (SIGINT)')
  })

  it('uses process.exit(130) by default on the second SIGINT', async () => {
    let releaseCancel!: () => void
    const cancelGate = new Promise<void>(resolve => { releaseCancel = resolve })
    let sid = ''
    let fake!: Fake
    fake = fakeFor({
      'session/query': (params) => { sid = params.sessionId; return {} },
      'session/cancel': () => cancelGate,
      'session/wait': () => new Promise<void>(() => {}),
    })
    const baseline = new Set(process.listeners('SIGINT'))
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never)
    try {
      const run = captureRun(() => runExec({
        profile: profile(), mode: 'bridge', prompt: 'slow', connect: async () => fake.connection,
      }))
      await vi.waitFor(() => { expect(fake.calls.some(([method]) => method === 'session/wait')).toBe(true) })
      const runnerListeners = process.listeners('SIGINT').filter(listener => !baseline.has(listener))
      ;(runnerListeners[0] as () => void)()
      await vi.waitFor(() => { expect(fake.calls.some(([method]) => method === 'session/cancel')).toBe(true) })
      ;(runnerListeners[0] as () => void)()
      expect(exitSpy).toHaveBeenCalledWith(130)
      releaseCancel()
      const result = await run
      expect(result.code).toBe(130)
    } finally {
      exitSpy.mockRestore()
      releaseCancel()
    }
  })

  it('keeps SIGINT armed while the final connection close hangs and force-exits 130', async () => {
    let releaseClose!: () => void
    const closeGate = new Promise<void>(resolve => { releaseClose = resolve })
    let closeStarted!: () => void
    const closeStartedPromise = new Promise<void>(resolve => { closeStarted = resolve })
    const fake = answeringFake('done')
    const connection = fake.connection as unknown as { close: () => Promise<void> }
    connection.close = () => {
      closeStarted()
      return closeGate
    }
    const baseline = new Set(process.listeners('SIGINT'))
    const exits: number[] = []
    const run = captureRun(() => runExec({
      profile: profile(), mode: 'bridge', prompt: 'hi', connect: async () => fake.connection,
      exit: (code: number) => { exits.push(code) },
    }))
    await closeStartedPromise
    const runnerListeners = process.listeners('SIGINT').filter(listener => !baseline.has(listener))
    expect(runnerListeners.length).toBeGreaterThan(0)
    // First SIGINT while close() hangs starts graceful teardown but leaves the close pending.
    ;(runnerListeners[0] as () => void)()
    expect(exits).toEqual([])
    // Second SIGINT during the hanging close still force-exits 130.
    ;(runnerListeners[0] as () => void)()
    expect(exits).toEqual([130])
    releaseClose()
    const result = await run
    expect(result.code).toBe(0)
    expect(result.err).toContain('forced exit (SIGINT)')
  })
})
