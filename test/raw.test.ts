import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { rawExitCode, rawFinishIsComplete, rawFinishIsTruncated, runRaw } from '../src/commands/raw.js'
import type { ResolvedProfile } from '../src/types.js'

/**
 * A stand-in `dsh` binary for `raw`. It answers `--dump-config` and `initialize`,
 * then — when it receives `session/query` — acknowledges the request and
 * immediately dies (STUB_MODE=crash, the audit S7 case: no completion
 * notification will ever follow) or reports a completed query
 * (STUB_MODE=complete, the ordinary path).
 */
const STUB = `#!/usr/bin/env node
import { createInterface } from 'node:readline'

const args = process.argv.slice(2)
if (args.includes('--dump-config')) {
  process.stdout.write([
    "- id: agent-default-model",
    "  name: '@deepseek-ai/dsh-agent-default-model'",
    '  config:',
    '    provider: stub',
    '    model: stub-model',
    '',
  ].join('\\n'))
  process.exit(0)
}

const mode = process.env.STUB_MODE ?? 'crash'
const rl = createInterface({ input: process.stdin })
rl.on('line', (line) => {
  let msg
  try { msg = JSON.parse(line) } catch { return }
  if (msg.method === 'initialize' && msg.id !== undefined) {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: { serverInfo: { name: 'stub', version: '1.0.0' }, capabilities: {} },
    }) + '\\n')
    return
  }
  if (msg.method === 'session/query' && msg.id !== undefined) {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { accepted: true } }) + '\\n')
    const sessionId = msg.params?.sessionId
    if (mode === 'crash') {
      // Acknowledge, then die: nothing else is ever sent for this session.
      setTimeout(() => process.exit(1), 20)
      return
    }
    if (mode === 'truncated') {
      // A token-limited answer: some text, but the answer is incomplete.
      process.stdout.write(JSON.stringify({
        jsonrpc: '2.0',
        method: 'session.query.completed',
        params: { sessionId, finishReason: 'length', finalResponse: 'partial answer' },
      }) + '\\n')
      return
    }
    if (mode === 'maxtokens') {
      // The bridge's own vocabulary: a turn/end event with dsh's max-tokens reason kind, then
      // the idle status that settles the turn (no session.query.completed at all).
      process.stdout.write(JSON.stringify({
        jsonrpc: '2.0',
        method: 'session.status',
        params: { sessionId, status: 'running' },
      }) + '\\n')
      process.stdout.write(JSON.stringify({
        jsonrpc: '2.0',
        method: 'session.event',
        params: { sessionId, event: { type: 'turn/end', data: { turn: 1, reason: { kind: 'max-tokens' } } } },
      }) + '\\n')
      process.stdout.write(JSON.stringify({
        jsonrpc: '2.0',
        method: 'session.status',
        params: { sessionId, status: 'idle' },
      }) + '\\n')
      return
    }
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      method: 'session.query.completed',
      params: { sessionId, finishReason: 'stop', finalResponse: 'done' },
    }) + '\\n')
    return
  }
  if (msg.method === 'shutdown') process.exit(0)
})
`

let dir = ''
let stub = ''
let previousBin: string | undefined

function profile(env: Record<string, string> = {}): ResolvedProfile {
  return {
    name: 'stub', dshProfile: 'stub', dshHome: join(dir, 'dsh-home'), cwd: dir,
    patches: [], env,
  }
}

async function captureConsole(run: () => Promise<number>): Promise<{ code: number; out: string; err: string }> {
  const out: string[] = []
  const err: string[] = []
  const log = vi.spyOn(console, 'log').mockImplementation((...parts: unknown[]) => { out.push(parts.map(String).join(' ')) })
  const error = vi.spyOn(console, 'error').mockImplementation((...parts: unknown[]) => { err.push(parts.map(String).join(' ')) })
  try {
    const code = await run()
    return { code, out: out.join('\n'), err: err.join('\n') }
  } finally {
    log.mockRestore()
    error.mockRestore()
  }
}

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'dsh-tui-raw-'))
  stub = join(dir, 'stub-dsh.mjs')
  writeFileSync(stub, STUB, 'utf8')
  chmodSync(stub, 0o755)
  previousBin = process.env.DSH_TUI_DSH_BIN
  process.env.DSH_TUI_DSH_BIN = stub
})

afterAll(() => {
  if (previousBin === undefined) delete process.env.DSH_TUI_DSH_BIN
  else process.env.DSH_TUI_DSH_BIN = previousBin
  rmSync(dir, { recursive: true, force: true })
})

describe('raw completion', () => {
  it('settles when the dsh child dies right after acknowledging the query (audit S7)', async () => {
    // Before the fix the completion promise never settled: the top-level await
    // stayed pending, node exited 13 and the overlay temp dir was left behind.
    const result = await Promise.race([
      captureConsole(() => runRaw({ profile: profile({ STUB_MODE: 'crash' }), mode: 'stock', prompt: 'hi', json: false, yes: false })),
      new Promise<'timeout'>(resolve => { setTimeout(() => { resolve('timeout') }, 4000) }),
    ])
    expect(result).not.toBe('timeout')
    if (result === 'timeout') return
    expect(result.code).toBe(1)
    expect(result.out).toContain('[query]')
    expect(result.err).toContain('dsh child exited')
  }, 10_000)

  it('still reports a completed turn and exits 0', async () => {
    const result = await captureConsole(() => runRaw({ profile: profile({ STUB_MODE: 'complete' }), mode: 'stock', prompt: 'hi', json: false, yes: false }))
    expect(result.code).toBe(0)
    expect(result.out).toContain('[completed] finish=stop')
    expect(result.out).toContain('done')
    expect(result.err).not.toContain('dsh child exited')
  }, 10_000)

  it('exits nonzero on a truncated answer (finish=length) so automation sees the truncation (B08)', async () => {
    const truncated = await captureConsole(() => runRaw({
      profile: profile({ STUB_MODE: 'truncated' }), mode: 'stock', prompt: 'hi', json: false, yes: false,
    }))
    expect(truncated.code).toBe(1)
    expect(truncated.out).toContain('partial answer')
    expect(truncated.err).toContain('truncated (finish=length)')
    expect(truncated.err).toContain('--allow-truncated')

    // The bridge's own vocabulary: a `turn/end` with dsh's `max-tokens` reason kind.
    const maxTokens = await captureConsole(() => runRaw({
      profile: profile({ STUB_MODE: 'maxtokens' }), mode: 'stock', prompt: 'hi', json: false, yes: false,
    }))
    expect(maxTokens.code).toBe(1)
    // dsh's `max-tokens` reason is the truncation case, so the notice names it as such.
    expect(maxTokens.err).toContain('truncated (finish=max-tokens)')
  }, 20_000)

  it('opts a token-limited answer back into exit 0 with --allow-truncated', async () => {
    const allowed = await captureConsole(() => runRaw({
      profile: profile({ STUB_MODE: 'truncated' }), mode: 'stock', prompt: 'hi', json: false, yes: false, allowTruncated: true,
    }))
    expect(allowed.code).toBe(0)
    // The answer is still printed and the finish line still names the truncation; only
    // the nonzero-exit notice is gone, so a script opting in sees a clean stderr.
    expect(allowed.out).toContain('partial answer')
    expect(allowed.out).toContain('[completed] finish=length')
    expect(allowed.err).not.toContain('raw:')

    // The opt-in covers truncation only: a child that died mid-turn still fails.
    const crashed = await captureConsole(() => runRaw({
      profile: profile({ STUB_MODE: 'crash' }), mode: 'stock', prompt: 'hi', json: false, yes: false, allowTruncated: true,
    }))
    expect(crashed.code).toBe(1)
    expect(crashed.err).toContain('dsh child exited')
  }, 20_000)

  it('keeps the exit nonzero in --json mode when the answer is truncated', async () => {
    const result = await captureConsole(() => runRaw({
      profile: profile({ STUB_MODE: 'truncated' }), mode: 'stock', prompt: 'hi', json: true, yes: false,
    }))
    expect(result.code).toBe(1)
    // JSON mode prints only the raw notification lines; the human notice stays out.
    expect(result.out).toContain('"method":"session.query.completed"')
    expect(result.err).not.toContain('truncated (finish=length)')
  }, 10_000)
})

describe('raw exit-code contract (B08)', () => {
  it('exits 0 only for a complete answer', () => {
    for (const finish of ['completed', 'stop', 'end_turn', 'stop_sequence', 'STOP']) {
      expect(rawFinishIsComplete(finish), finish).toBe(true)
      expect(rawExitCode({ finishReason: finish }), finish).toBe(0)
    }
    for (const finish of ['length', 'max_tokens', 'max-tokens', 'content_filter']) {
      expect(rawFinishIsTruncated(finish), finish).toBe(true)
      expect(rawExitCode({ finishReason: finish }), finish).toBe(1)
    }
    for (const finish of ['error', 'aborted', 'interrupted', 'blocked', 'forked', 'tool_calls', '', 'unknown']) {
      expect(rawExitCode({ finishReason: finish }), finish).toBe(1)
    }
    // No finish reason at all is incomplete, not success.
    expect(rawExitCode({})).toBe(1)
  })

  it('lets --allow-truncated cover truncation only', () => {
    for (const finish of ['length', 'max-tokens', 'max_tokens', 'content_filter']) {
      expect(rawExitCode({ finishReason: finish, allowTruncated: true }), finish).toBe(0)
    }
    // A complete answer needs no opt-in; an error/abort never gets one.
    expect(rawExitCode({ finishReason: 'stop', allowTruncated: true })).toBe(0)
    for (const finish of ['error', 'aborted', 'interrupted', 'blocked', 'tool_calls', undefined]) {
      expect(rawExitCode({ finishReason: finish, allowTruncated: true }), String(finish)).toBe(1)
    }
    // An interrupt or a child that exited mid-turn fails however the turn reason read.
    expect(rawExitCode({ finishReason: 'length', interrupted: true, allowTruncated: true })).toBe(1)
    expect(rawExitCode({ finishReason: 'length', exited: 'code 1', allowTruncated: true })).toBe(1)
    expect(rawExitCode({ finishReason: 'stop', exited: 'code 1' })).toBe(1)
    expect(rawExitCode({ finishReason: 'stop', interrupted: true })).toBe(1)
  })
})
