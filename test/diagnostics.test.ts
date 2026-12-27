import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { connect } from '../src/dsh/connection.js'
import { runProbe } from '../src/commands/probe.js'
import { runRaw } from '../src/commands/raw.js'
import { SessionController } from '../src/ui/controller.js'
import type { Connection } from '../src/dsh/connection.js'
import type { ResolvedProfile } from '../src/types.js'

/**
 * A stand-in `dsh` binary. It answers `--dump-config` with a minimal profile and,
 * when launched as the server, writes diagnostics carrying credentials to stderr
 * (an inherited token, a profile-env key, a Bearer header and a URL password)
 * before either failing the initialize handshake (`STUB_MODE=fail`) or answering it.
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

const inherited = process.env.INHERITED_TOKEN ?? ''
const targetKey = process.env.API_KEY ?? ''
process.stderr.write(\`warn: inherited token \${inherited}\\n\`)
process.stderr.write(\`warn: profile key \${targetKey}\\n\`)
process.stderr.write('warn: Authorization: Bearer bearer-marker-123\\n')
process.stderr.write('warn: endpoint http://operator:pw-marker-999@example.test:8001\\n')
process.stderr.write('error: dependency failed to import\\n')

if (process.env.STUB_MODE === 'fail') process.exit(1)

const rl = createInterface({ input: process.stdin })
rl.on('line', (line) => {
  let msg
  try { msg = JSON.parse(line) } catch { return }
  if (msg.method === 'initialize' && msg.id !== undefined) {
    // Leave the stderr chunks plenty of time to arrive before the handshake resolves.
    setTimeout(() => {
      process.stdout.write(JSON.stringify({
        jsonrpc: '2.0',
        id: msg.id,
        result: { serverInfo: { name: 'stub', version: '1.0.0' }, capabilities: {} },
      }) + '\\n')
    }, 120)
  }
  if (msg.method === 'shutdown') process.exit(0)
})
`

const INHERITED = 'inherited-marker-4242'
const TARGET_KEY = 'sk-profile-marker-9876'
const BEARER = 'bearer-marker-123'
const URL_PASSWORD = 'pw-marker-999'

const MARKERS = [INHERITED, TARGET_KEY, BEARER, URL_PASSWORD]

let dir = ''
let stub = ''
let previousBin: string | undefined
let previousToken: string | undefined

function profile(env: Record<string, string> = {}): ResolvedProfile {
  return {
    name: 'stub', dshProfile: 'stub', dshHome: join(dir, 'dsh-home'), cwd: dir,
    patches: [], env: { API_KEY: TARGET_KEY, ...env },
  }
}

function expectRedacted(text: string): void {
  expect(text).toContain('[redacted]')
  for (const marker of MARKERS) expect(text).not.toContain(marker)
}

async function captureConsole(run: () => Promise<unknown>): Promise<{ out: string; err: string }> {
  const out: string[] = []
  const err: string[] = []
  const log = vi.spyOn(console, 'log').mockImplementation((...parts: unknown[]) => { out.push(parts.map(String).join(' ')) })
  const error = vi.spyOn(console, 'error').mockImplementation((...parts: unknown[]) => { err.push(parts.map(String).join(' ')) })
  try {
    await run()
  } finally {
    log.mockRestore()
    error.mockRestore()
  }
  return { out: out.join('\n'), err: err.join('\n') }
}

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'dsh-tui-diagnostics-'))
  stub = join(dir, 'stub-dsh.mjs')
  writeFileSync(stub, STUB, 'utf8')
  chmodSync(stub, 0o755)
  previousBin = process.env.DSH_TUI_DSH_BIN
  previousToken = process.env.INHERITED_TOKEN
  process.env.DSH_TUI_DSH_BIN = stub
  process.env.INHERITED_TOKEN = INHERITED
})

afterAll(() => {
  if (previousBin === undefined) delete process.env.DSH_TUI_DSH_BIN
  else process.env.DSH_TUI_DSH_BIN = previousBin
  if (previousToken === undefined) delete process.env.INHERITED_TOKEN
  else process.env.INHERITED_TOKEN = previousToken
  rmSync(dir, { recursive: true, force: true })
})

describe('diagnostic credential redaction', () => {
  it('redacts a failed init error — inherited tokens, profile keys, Bearer headers and URL passwords', async () => {
    const message = await connect({ profile: profile({ STUB_MODE: 'fail' }), mode: 'stock' })
      .then(() => '', (error: Error) => error.message)
    expect(message).toContain('dsh diagnostics')
    expectRedacted(message)
  })

  it('redacts what `probe` prints when the connection fails', async () => {
    const { err } = await captureConsole(() => runProbe({ profile: profile({ STUB_MODE: 'fail' }), mode: 'stock', json: true, showOverlay: false }))
    expect(err).toContain('probe failed')
    expectRedacted(err)
  })

  it('redacts the diagnostics a live connection keeps and `probe --json` reports', async () => {
    const connection = await connect({ profile: profile(), mode: 'stock' })
    try {
      const lines = connection.diagnostics()
      expect(lines.length).toBeGreaterThan(0)
      expectRedacted(lines.join('\n'))
      expectRedacted(connection.stderrLines.join('\n'))
    } finally {
      await connection.close()
    }
    const { out } = await captureConsole(() => runProbe({ profile: profile(), mode: 'stock', json: true, showOverlay: false }))
    expect(out).toContain('"diagnostics"')
    const report = JSON.parse(out) as Record<string, unknown>
    expect(report.profile).toBe('stub')
    expect(report.dshProfile).toBe('stub')
    expect(Object.prototype.hasOwnProperty.call(report, 'target')).toBe(false)
    expectRedacted(out)
  })

  it('redacts what `raw` prints when the connection fails', async () => {
    const { err } = await captureConsole(() => runRaw({ profile: profile({ STUB_MODE: 'fail' }), mode: 'stock', prompt: 'hi', json: false, yes: false }))
    expect(err).toContain('raw failed')
    expectRedacted(err)
  })

  it('redacts `/diag` stderr lines, including inherited tokens the profile env does not name', () => {
    const stderrLines = [
      `warn: inherited token ${INHERITED}`,
      `error: endpoint http://operator:${URL_PASSWORD}@example.test:8001`,
    ]
    const connection = {
      profile: profile(),
      route: { provider: 'stub', model: 'stub-model' },
      capabilities: {},
      serverInfo: {},
      overlaySummary: { disabled: [], inserted: [], overridden: [], ignoredOverrides: [] },
      stderrLines,
      diagnostics: () => stderrLines,
      client: { onNotification: () => {}, onRequest: () => {}, request: () => Promise.resolve({}) },
    } as unknown as Connection
    const controller = new SessionController(connection)
    const tail = controller.stderrTail(20).join('\n')
    expect(tail).toContain('inherited token [redacted]')
    expect(tail).toContain('http://[redacted]@example.test:8001')
    expectRedacted(tail)
  })

  it('keeps the overlay text on disk readable when the diagnostics are scrubbed', async () => {
    const connection = await connect({ profile: profile(), mode: 'stock' })
    try {
      expect(readFileSync(connection.overlayPath, 'utf8')).toContain('- insert:')
    } finally {
      await connection.close()
    }
  })
})

describe('probe --json --overlay stays machine-readable (review B10)', () => {
  it('keeps stdout one JSON document that carries the overlay path and text', async () => {
    const { out, err } = await captureConsole(() => runProbe({ profile: profile(), mode: 'stock', json: true, showOverlay: true }))
    expect(err).toBe('')
    // `JSON.parse` accepts the whole of stdout: the requested overlay travels inside the
    // report object, not as a heading + YAML block appended after it (which made every
    // machine-readable consumer's `JSON.parse` fail).
    const report = JSON.parse(out) as { overlay?: unknown; overlayPath?: unknown; overlayText?: unknown }
    expect(report.overlay).toBeDefined()
    expect(report).toMatchObject({ profile: 'stub', dshProfile: 'stub', mode: 'stock' })
    expect(report).not.toHaveProperty('target')
    expect(typeof report.overlayPath).toBe('string')
    expect(String(report.overlayPath).length).toBeGreaterThan(0)
    expect(String(report.overlayText)).toContain('- insert:')
    expect(out).not.toContain('--- overlay (')
  })

  it('prints the overlay as a trailing block in human mode and omits it from plain JSON', async () => {
    const human = await captureConsole(() => runProbe({ profile: profile(), mode: 'stock', json: false, showOverlay: true }))
    expect(human.err).toBe('')
    expect(human.out).toContain('profile:    stub (dsh profile stub, stock)')
    expect(human.out).not.toMatch(/\btarget:/)
    expect(human.out).toContain('--- overlay (')
    expect(human.out).toContain('- insert:')

    const plain = await captureConsole(() => runProbe({ profile: profile(), mode: 'stock', json: true, showOverlay: false }))
    const parsed = JSON.parse(plain.out) as Record<string, unknown>
    expect(parsed.overlay).toBeDefined()
    expect(Object.prototype.hasOwnProperty.call(parsed, 'overlayText')).toBe(false)
    expect(Object.prototype.hasOwnProperty.call(parsed, 'overlayPath')).toBe(false)
  })
})
