import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { appRunnerRows, availableNativeCommands, defaultRouteFromDump, parseDump, presetRegistryRowsWithoutPresets, profileDumpArgs, readProfileDump, sdkServerRows } from '../src/dsh/profile.js'
import type { ResolvedTarget } from '../src/types.js'

const DUMP = `# == @deepseek-ai/dsh-base
- id: agent-default-model
  name: '@deepseek-ai/dsh-agent-default-model'
  config:
    provider: example-provider
    model: Example-Model
    reasoningEffort: xhigh
# == @deepseek-ai/dsh-headless, patched by profile
- id: agent-preset-registry
  name: '@deepseek-ai/dsh-agent-preset-registry'
  disabled: false
- id: headless-startup
  name: '@deepseek-ai/dsh-headless/startup'
- id: headless-runner
  name: '@deepseek-ai/dsh-headless'
  inject:
    - headlessStartup
  config:
    task: !!js ctx.headlessStartup.task
- id: flare-agent-default-model
  name: '@deepseek-ai/dsh-agent-default-model'
  config:
    provider: flare
    model: local-model
`

describe('parseDump', () => {
  it('reads rows, names, disabled flags and config scalars', () => {
    const rows = parseDump(DUMP)
    expect(rows.map(row => row.id)).toEqual(['agent-default-model', 'agent-preset-registry', 'headless-startup', 'headless-runner', 'flare-agent-default-model'])
    expect(rows.find(row => row.id === 'agent-default-model')?.config).toEqual({ provider: 'example-provider', model: 'Example-Model', reasoningEffort: 'xhigh' })
    expect(rows.find(row => row.id === 'agent-preset-registry')?.disabled).toBe(false)
    expect(rows.find(row => row.id === 'headless-runner')?.name).toBe('@deepseek-ai/dsh-headless')
  })
})

describe('defaultRouteFromDump', () => {
  it('uses the first enabled agent-default-model row', () => {
    expect(defaultRouteFromDump(parseDump(DUMP))).toEqual({ provider: 'example-provider', model: 'Example-Model', reasoningEffort: 'xhigh' })
    const disabled = DUMP.replace('- id: agent-default-model\n', '- id: agent-default-model\n  disabled: true\n')
    expect(defaultRouteFromDump(parseDump(disabled))).toEqual({ provider: 'flare', model: 'local-model' })
  })
})

describe('overlay disabling rules', () => {
  it('disables the headless runner but keeps the startup provider', () => {
    const rows = parseDump(DUMP)
    expect(appRunnerRows(rows).map(row => row.id)).toEqual(['headless-runner'])
  })
  it('disables a preset registry that defines no presets', () => {
    const rows = parseDump(DUMP)
    expect(presetRegistryRowsWithoutPresets(rows).map(row => row.id)).toEqual(['agent-preset-registry'])
    const withPreset = parseDump(DUMP + "- id: preset-standard\n  name: '@deepseek-ai/dsh-agent-preset'\n  disabled: false\n")
    expect(presetRegistryRowsWithoutPresets(withPreset)).toEqual([])
  })
  it('finds enabled stock sdk servers', () => {
    const rows = parseDump("- id: sdk-jsonrpc-server\n  name: '@deepseek-ai/dsh-sdk-jsonrpc-server'\n")
    expect(sdkServerRows(rows).map(row => row.id)).toEqual(['sdk-jsonrpc-server'])
  })
  it('offers only the native commands whose host row is enabled', () => {
    const profile = parseDump([
      "- id: plan-mode\n  name: '@deepseek-ai/dsh-plan-mode'\n  disabled: true",
      "- id: command-goal\n  name: '@deepseek-ai/dsh-command-goal'\n  disabled: true",
      "- id: command-compact\n  name: '@deepseek-ai/dsh-command-compact'",
      "- id: permission\n  name: '@deepseek-ai/dsh-permission-presets'\n  disabled: false",
    ].join('\n') + '\n')
    expect([...availableNativeCommands(profile)].sort()).toEqual(['/compact', '/permission'])
    // a profile with none of those rows serves none of those commands
    expect(availableNativeCommands(parseDump(DUMP)).size).toBe(0)
  })
  it('disables every app runner family, leaving startup rows and unrelated plugins alone', () => {
    const rows = parseDump([
      "- id: web-runtime\n  name: '@deepseek-ai/dsh-web-app'",
      "- id: webserver\n  name: '@deepseek-ai/dsh-host-webserver'",
      "- id: web-startup\n  name: '@deepseek-ai/dsh-web/startup'",
      "- id: acp-runner\n  name: '@deepseek-ai/dsh-acp'",
      "- id: headless-runner\n  name: '@deepseek-ai/dsh-headless'",
      "- id: headless-startup\n  name: '@deepseek-ai/dsh-headless/startup'",
      "- id: other\n  name: '@deepseek-ai/dsh-tool-plugin-manager'",
    ].join('\n') + '\n')
    expect(appRunnerRows(rows).map(row => row.id)).toEqual(['web-runtime', 'webserver', 'acp-runner', 'headless-runner'])
    expect(defaultRouteFromDump(rows)).toBeUndefined()
  })
})

describe('parseDump config blocks', () => {
  it('keeps each row config block verbatim, nested values and typed scalars included', () => {
    const rows = parseDump([
      '- id: flare-agent',
      "  name: 'plugins/flare/agent.js'",
      '  disabled: false',
      '  config:',
      '    progressUpdates: false',
      '    roots:',
      '      - /a',
      '      - /b',
      '- id: headless-runner',
      "  name: '@deepseek-ai/dsh-headless'",
      '  config:',
      '    task: !!js ctx.headlessStartup.task',
      '  inject:',
      '    - headlessStartup',
    ].join('\n') + '\n')
    expect(rows.find(row => row.id === 'flare-agent')?.configBlock).toEqual([
      '    progressUpdates: false',
      '    roots:',
      '      - /a',
      '      - /b',
    ])
    // Fields that follow a config block (`inject:`) are not part of it.
    expect(rows.find(row => row.id === 'headless-runner')?.configBlock).toEqual([
      '    task: !!js ctx.headlessStartup.task',
    ])
    // A row without a config block carries an empty one.
    expect(parseDump("- id: bare\n  name: '@x/y'\n")[0]?.configBlock).toEqual([])
  })
})

describe('profileDumpArgs', () => {
  const base: ResolvedTarget = { name: 'flare', profile: 'flare', dshHome: '/h', cwd: '/tmp', patches: [], env: {} }

  it('passes the user patches in order, before --dump-config', () => {
    const target = { ...base, patches: ['/patches/a.yml', '/patches/b.yml'] }
    expect(profileDumpArgs(target)).toEqual([
      '--profile', 'flare',
      '--patch', '/patches/a.yml',
      '--patch', '/patches/b.yml',
      '--dump-config',
    ])
    expect(profileDumpArgs(target, [])).toEqual(['--profile', 'flare', '--dump-config'])
  })
})

describe('readProfileDump', () => {
  it('hands the target patches to `dsh --dump-config` and parses what it prints', () => {
    const dir = mkdtempSync(join(tmpdir(), 'dsh-tui-profile-'))
    const stub = join(dir, 'stub-dsh.mjs')
    writeFileSync(stub, `#!/usr/bin/env node
process.stdout.write('# args: ' + process.argv.slice(2).join(' ') + '\\n')
process.stdout.write([
  '- id: agent-default-model',
  "  name: '@deepseek-ai/dsh-agent-default-model'",
  '  config:',
  '    provider: stub',
  '    model: stub-model',
  '',
].join('\\n'))
`, 'utf8')
    chmodSync(stub, 0o755)
    const previous = process.env.DSH_TUI_DSH_BIN
    process.env.DSH_TUI_DSH_BIN = stub
    try {
      const target: ResolvedTarget = {
        name: 'stub', profile: 'stub', dshHome: dir, cwd: dir,
        patches: ['/patches/route.yml'], env: {},
      }
      const dump = readProfileDump(target)
      expect(dump.raw).toContain('--profile stub --patch /patches/route.yml --dump-config')
      expect(dump.rows.find(row => row.id === 'agent-default-model')?.config).toEqual({ provider: 'stub', model: 'stub-model' })
      expect(defaultRouteFromDump(dump.rows)).toEqual({ provider: 'stub', model: 'stub-model' })
    } finally {
      if (previous === undefined) delete process.env.DSH_TUI_DSH_BIN
      else process.env.DSH_TUI_DSH_BIN = previous
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('redacts credential values out of dsh stderr when --dump-config fails (Wave B2)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'dsh-tui-profile-redact-'))
    const stub = join(dir, 'stub-dsh.mjs')
    writeFileSync(stub, `#!/usr/bin/env node
process.stderr.write('route failed for ' + (process.env.FLARE_API_KEY ?? '') + ' using Authorization: Bearer tok-leak-9876\\n')
process.exit(1)
`, 'utf8')
    chmodSync(stub, 0o755)
    const previous = process.env.DSH_TUI_DSH_BIN
    process.env.DSH_TUI_DSH_BIN = stub
    try {
      const target: ResolvedTarget = {
        name: 'stub', profile: 'stub', dshHome: dir, cwd: dir,
        patches: [], env: { FLARE_API_KEY: 'super-secret-marker-9876' },
      }
      let message = ''
      try {
        readProfileDump(target)
      } catch (error) {
        message = error instanceof Error ? error.message : String(error)
      }
      expect(message).toContain('exited 1')
      expect(message).toContain('route failed for [redacted]')
      expect(message).not.toContain('super-secret-marker-9876')
      expect(message).not.toContain('tok-leak-9876')
    } finally {
      if (previous === undefined) delete process.env.DSH_TUI_DSH_BIN
      else process.env.DSH_TUI_DSH_BIN = previous
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
