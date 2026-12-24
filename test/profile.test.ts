import { describe, expect, it } from 'vitest'
import { appRunnerRows, availableNativeCommands, defaultRouteFromDump, parseDump, presetRegistryRowsWithoutPresets, sdkServerRows } from '../src/dsh/profile.js'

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
