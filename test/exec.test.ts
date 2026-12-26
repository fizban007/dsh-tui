import { mkdtempSync, rmSync, truncateSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import {
  ExecUsageError, MAX_EXEC_IMAGE_BYTES, MAX_EXEC_IMAGE_BYTES as IMAGE_CAP, detectImageMimeType, loadExecImage,
  loadExecImages, parseExecPermission, parseExecTimeout, resolveExecPrompt, runExec,
} from '../src/commands/exec.js'
import type { Connection } from '../src/dsh/connection.js'
import type { ResolvedTarget } from '../src/types.js'
import { makeFakeConnection } from './support/fixtures.js'

/** A PNG's magic bytes: the only thing `--image` validation trusts. */
const PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d])
const JPEG_BYTES = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10])
const GIF_BYTES = Buffer.from('GIF89a\x01\x00\x01\x00', 'latin1')
const WEBP_BYTES = Buffer.concat([Buffer.from('RIFF', 'latin1'), Buffer.from([0x10, 0, 0, 0]), Buffer.from('WEBP', 'latin1')])

function scratch(): string {
  return mkdtempSync(join(tmpdir(), 'dsh-tui-exec-'))
}

function target(cwd = '/work', env: Record<string, string> = { API_KEY: 'sk-secret-12345678' }): ResolvedTarget {
  return { name: 'flare', profile: 'flare', dshHome: '/tmp/.dsh', cwd, patches: [], env }
}

/** Capture the two output surfaces `runExec` uses. */
async function captureRun(run: () => Promise<number>): Promise<{ code: number; out: string; err: string }> {
  const out: string[] = []
  const err: string[] = []
  const log = vi.spyOn(console, 'log').mockImplementation((...parts: unknown[]) => { out.push(parts.map(String).join(' ')) })
  const error = vi.spyOn(console, 'error').mockImplementation((...parts: unknown[]) => { err.push(parts.map(String).join(' ')) })
  const write = vi.spyOn(process.stdout, 'write').mockImplementation(((chunk: string | Uint8Array) => {
    out.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'))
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
  return makeFakeConnection(handlers, { target: { cwd: '/work' } })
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
      target: target(), mode: 'bridge', prompt: 'hello', connect: async () => fake.connection,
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
      const code = await runExec({ target: target(), mode: 'bridge', prompt: 'hello', connect: async () => fake.connection })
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
      target: target(), mode: 'bridge', prompt: 'hello', connect: async () => failing.connection,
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
      target: target(), mode: 'stock', prompt: 'hello', connect: async () => fake.connection,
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
      target: target(), mode: 'bridge', prompt: 'follow up', resumeId: 'stored-session-1', permission: 'read-only',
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
      target: target(), mode: 'bridge', prompt: 'next', continueLatest: true, connect: async () => fake.connection,
    }))
    expect(result.code).toBe(0)
    expect(result.out).toBe('continued latest\n')
    expect(fake.calls.find(([method]) => method === 'session/list')).toEqual([
      'session/list', { cwd: '/work', limit: 1 },
    ])
    expect(fake.calls.find(([method]) => method === 'session/resume')).toEqual(['session/resume', { sessionId: 'latest-1' }])

    const empty = fakeFor({ 'session/list': () => ({ sessions: [], total: 0 }) })
    const none = await captureRun(() => runExec({
      target: target(), mode: 'bridge', prompt: 'next', continueLatest: true, connect: async () => empty.connection,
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
      target: target(), mode: 'bridge', prompt: 'inspect', permission: 'read-only', connect: async () => fake.connection,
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
      target: target(), mode: 'stock', prompt: 'inspect', permission: 'read-only', connect: async () => stock.connection,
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
      target: target(), mode: 'bridge', prompt: 'run tests', connect: async () => fake.connection,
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
      target: target(), mode: 'bridge', prompt: 'run tests', allowDenied: true, connect: async () => allowedFake.connection,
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
      target: target(), mode: 'bridge', prompt: 'run tests', yes: true, connect: async () => fake.connection,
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
      target: target(), mode: 'bridge', prompt: 'push it', connect: async () => fake.connection,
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
      target: target(), mode: 'bridge', prompt: 'clean up', connect: async () => noticeFake.connection,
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
      target: target(), mode: 'bridge', prompt: 'q', connect: async () => quiet.connection,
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
      target: target(), mode: 'bridge', prompt: 'q', verbose: true, connect: async () => verbose.connection,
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
      target: target(), mode: 'bridge', prompt: 'q', showThinking: true, connect: async () => think.connection,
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
      target: target(), mode: 'bridge', prompt: 'hi', printSessionId: true, connect: async () => fake.connection,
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
      target: target(), mode: 'bridge', prompt: 'write a book', connect: async () => fake.connection,
    }))
    expect(truncated.code).toBe(1)
    expect(truncated.out).toBe('partial answer\n')
    expect(truncated.err).toContain('the answer was truncated (finish=max-tokens)')

    const allowed = await captureRun(() => runExec({
      target: target(), mode: 'bridge', prompt: 'write a book', allowTruncated: true, connect: async () => fake.connection,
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
        target: target(), mode: 'bridge', prompt: 'slow', connect: async () => fake.connection,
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
      target: target(), mode: 'bridge', prompt: 'slow', timeoutMs: 25, connect: async () => fake.connection,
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
      target: target(), mode: 'bridge', prompt: 'hi', connect: async () => fake.connection,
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
      target: target(), mode: 'bridge', prompt: 'hi', connect: async () => dying.connection,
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
      target: target(), mode: 'bridge', prompt: 'hi',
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
        target: target(), mode: 'bridge', prompt: 'describe it', images, connect: async () => fake.connection,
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
