/**
 * Checks against the real `dsh --dump-config` (audit B3, B4), run only when a dsh
 * binary is available. Each test uses a throwaway DSH_HOME and the built-in
 * `headless` profile, so the user's own profiles are never read.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { availableNativeCommands, defaultRouteFromDump, readProfileDump } from '../src/dsh/profile.js'
import { dshBin } from '../src/dsh/spawn.js'
import { writeOverlay } from '../src/launch/overlay.js'
import type { ResolvedProfile } from '../src/types.js'

const available = spawnSync(dshBin(), ['--version'], { encoding: 'utf8', timeout: 20_000 }).status === 0

/** Each row's dumped block (its `- id:` line through the line before the next row or section comment). */
function rowBlocks(raw: string): Map<string, string[]> {
  const blocks = new Map<string, string[]>()
  let current: string[] | undefined
  for (const line of raw.split('\n')) {
    const id = /^- id:\s*(.+)$/.exec(line)
    if (id !== null) {
      current = [line]
      blocks.set((id[1] ?? '').replace(/^['"]|['"]$/g, ''), current)
      continue
    }
    if (/^(#|- )/.test(line) || line.trim().length === 0) { current = undefined; continue }
    current?.push(line)
  }
  return blocks
}

describe.skipIf(!available)('real dsh --dump-config', () => {
  let home: string
  let profile: ResolvedProfile
  beforeAll(() => {
    home = mkdtempSync(join(tmpdir(), 'dsh-tui-real-'))
    profile = { name: 'headless', dshProfile: 'headless', dshHome: home, cwd: home, patches: [], env: {} }
  })
  afterAll(() => { rmSync(home, { recursive: true, force: true }) })

  it('B3: a one-key override leaves the rest of each row exactly as dsh composed it', () => {
    const before = readProfileDump(profile)
    // Rows with nested maps (`permission.presets`), `!!js` scalars and a row-level
    // `inject:` (`sandbox-policy`), and plain typed numbers (`session-title`).
    const overlay = writeOverlay(profile, before.rows, {
      mode: 'stock',
      configOverrides: {
        'session-title': { maxTitleBytes: 120 },
        'sandbox-policy': { mode: 'read-only' },
        permission: { dshTuiProbe: true },
      },
    })
    try {
      const after = readProfileDump({ ...profile, patches: [overlay.path] })
      const was = rowBlocks(before.raw)
      const now = rowBlocks(after.raw)
      const expected = (id: string, edit: (lines: string[]) => string[]): void => {
        expect(was.get(id), `${id} exists`).toBeDefined()
        expect(now.get(id)).toEqual(edit([...(was.get(id) ?? [])]))
      }
      expected('session-title', lines => lines.map(line => line.replace(/^ {4}maxTitleBytes: .*$/, '    maxTitleBytes: 120')))
      expected('sandbox-policy', lines => lines.map(line => line.replace(/^ {4}mode: .*$/, "    mode: read-only")))
      // `config:` is this row's last field, so the new key lands at the end of it.
      expected('permission', lines => [...lines, '    dshTuiProbe: true'])
      // The parsed scalars agree too.
      expect(after.rows.find(row => row.id === 'session-title')?.config).toEqual({
        ...before.rows.find(row => row.id === 'session-title')?.config,
        maxTitleBytes: '120',
      })
    } finally {
      rmSync(overlay.dir, { recursive: true, force: true })
    }
  })

  it('B4: inspection sees a profile patch that changes the route and disables plan mode', () => {
    const plain = readProfileDump(profile)
    expect(availableNativeCommands(plain.rows).has('/plan')).toBe(true)
    const route = defaultRouteFromDump(plain.rows)
    expect(route).toBeDefined()

    const patchDir = mkdtempSync(join(tmpdir(), 'dsh-tui-patch-'))
    const patch = join(patchDir, 'profile.patch.yml')
    writeFileSync(patch, [
      '- id: agent-default-model',
      '  config:',
      '    provider: patched-provider',
      '    model: patched-model',
      '- id: plan-mode',
      '  disabled: true',
      '',
    ].join('\n'), 'utf8')
    try {
      const patched = readProfileDump({ ...profile, patches: [patch] })
      expect(defaultRouteFromDump(patched.rows)).toEqual({ provider: 'patched-provider', model: 'patched-model' })
      expect(availableNativeCommands(patched.rows).has('/plan')).toBe(false)
    } finally {
      rmSync(patchDir, { recursive: true, force: true })
    }
  })
})
