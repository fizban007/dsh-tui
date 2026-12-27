import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

/**
 * The launcher adds a credential-shaped key of its own (`dshProcessEnv`), which the
 * old scan — `process.env` + the profile's `env` — never saw. Only an implementation
 * that scans the exact object the child is spawned with redacts this marker.
 */
const LAUNCHER_TOKEN = 'launcher-added-marker-7777'

vi.mock('../src/dsh/spawn.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/dsh/spawn.js')>()
  return {
    ...actual,
    dshProcessEnv: (profile: any, env: NodeJS.ProcessEnv = process.env) => ({
      ...actual.dshProcessEnv(profile, env),
      LAUNCHER_TOKEN: 'launcher-added-marker-7777',
    }),
  }
})

const { connect } = await import('../src/dsh/connection.js')
const { SessionController } = await import('../src/ui/controller.js')
type Connection = import('../src/dsh/connection.js').Connection
type ResolvedProfile = import('../src/types.js').ResolvedProfile

/** A stand-in `dsh` that echoes the launcher-added key to stderr and exits. */
const STUB = `#!/usr/bin/env node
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
process.stderr.write(\`error: launcher token \${process.env.LAUNCHER_TOKEN ?? ''}\\n\`)
process.exit(1)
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

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'dsh-tui-spawn-secrets-'))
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

describe('secrets come from the environment the child is spawned with', () => {
  it('redacts a credential the launcher adds to the child environment', async () => {
    const message = await connect({ profile: profile(), mode: 'stock' })
      .then(() => '', (error: Error) => error.message)
    expect(message).toContain('launcher token')
    expect(message).toContain('[redacted]')
    expect(message).not.toContain(LAUNCHER_TOKEN)
  })

  it('`/diag` stderr re-scan uses the same launcher-built environment', () => {
    const stderrLines = [`error: launcher token ${LAUNCHER_TOKEN}`]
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
    const tail = new SessionController(connection).stderrTail(20).join('\n')
    expect(tail).toContain('launcher token [redacted]')
    expect(tail).not.toContain(LAUNCHER_TOKEN)
  })
})
