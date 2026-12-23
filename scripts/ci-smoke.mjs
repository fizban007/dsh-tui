#!/usr/bin/env node
/** Real-dsh smoke: probe the shipped headless profile with the bridge and stock servers in a fresh DSH_HOME. */
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const dshBin = process.env.DSH_TUI_DSH_BIN ?? 'dsh'
const version = spawnSync(dshBin, ['--version'], { encoding: 'utf8' })
if (version.error !== undefined || version.status !== 0) {
  console.log(`ci-smoke: skipping (dsh not available: ${version.error?.message ?? version.stderr?.trim() ?? 'not found'})`)
  process.exit(0)
}
console.log(`ci-smoke: dsh ${version.stdout.trim()}`)

const cli = join(process.cwd(), 'dist', 'cli.js')
if (!existsSync(cli)) {
  console.error('ci-smoke: dist/cli.js is missing; run the build first')
  process.exit(1)
}

const home = mkdtempSync(join(tmpdir(), 'dsh-tui-smoke-'))
let failed = false
try {
  const cases = [
    { name: 'bridge', args: ['probe', '--profile', 'headless', '--cwd', tmpdir()], expect: ['(profile headless, bridge)', 'bridge:     v1', 'preset-dsh-tui-progress', 'sdk-app-startup, dsh-tui-bridge'] },
    { name: 'stock', args: ['probe', '--stock', '--profile', 'headless', '--cwd', tmpdir()], expect: ['(profile headless, stock)', 'bridge:     stock SDK server (no extensions)', 'preset-dsh-tui-progress', 'sdk-app-startup, sdk-jsonrpc-server'] },
  ]
  for (const item of cases) {
    const result = spawnSync(process.execPath, [cli, ...item.args], {
      encoding: 'utf8',
      env: { ...process.env, DSH_HOME: home },
      timeout: 60_000,
    })
    const output = `${result.stdout ?? ''}\n${result.stderr ?? ''}`
    const missing = item.expect.filter(needle => !output.includes(needle))
    if (result.status !== 0 || missing.length > 0) {
      failed = true
      console.error(`ci-smoke: ${item.name} FAILED (exit ${result.status ?? 'signal'})${missing.length > 0 ? `; missing ${missing.join(', ')}` : ''}`)
      console.error(output.split('\n').slice(0, 20).join('\n'))
    } else {
      console.log(`ci-smoke: ${item.name} ok`)
    }
  }
} finally {
  rmSync(home, { recursive: true, force: true })
}
process.exit(failed ? 1 : 0)
