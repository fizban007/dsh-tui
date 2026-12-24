import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { runRaw } from '../src/commands/raw.js'
import type { ResolvedTarget } from '../src/types.js'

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

function target(env: Record<string, string> = {}): ResolvedTarget {
  return {
    name: 'stub', profile: 'stub', dshHome: join(dir, 'dsh-home'), cwd: dir,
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
      captureConsole(() => runRaw({ target: target({ STUB_MODE: 'crash' }), mode: 'stock', prompt: 'hi', json: false, yes: false })),
      new Promise<'timeout'>(resolve => { setTimeout(() => { resolve('timeout') }, 4000) }),
    ])
    expect(result).not.toBe('timeout')
    if (result === 'timeout') return
    expect(result.code).toBe(1)
    expect(result.out).toContain('[query]')
    expect(result.err).toContain('dsh child exited')
  }, 10_000)

  it('still reports a completed turn and exits 0', async () => {
    const result = await captureConsole(() => runRaw({ target: target({ STUB_MODE: 'complete' }), mode: 'stock', prompt: 'hi', json: false, yes: false }))
    expect(result.code).toBe(0)
    expect(result.out).toContain('[completed] finish=stop')
    expect(result.out).toContain('done')
    expect(result.err).not.toContain('dsh child exited')
  }, 10_000)
})
