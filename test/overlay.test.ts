import { describe, expect, it } from 'vitest'
import { buildOverlayText, resolveConfigOverrides, summarizeOverlay } from '../src/launch/overlay.js'
import { parseDump } from '../src/dsh/profile.js'
import type { ResolvedTarget } from '../src/types.js'

const target: ResolvedTarget = { name: 'flare', profile: 'flare', dshHome: '/home/x/.dsh', cwd: '/tmp', patches: [], env: {} }
const ROWS = `- id: headless-startup
  name: '@deepseek-ai/dsh-headless/startup'
- id: headless-runner
  name: '@deepseek-ai/dsh-headless'
- id: agent-preset-registry
  name: '@deepseek-ai/dsh-agent-preset-registry'
  disabled: false
`
const WITH_AGENT = `${ROWS}- id: flare-agent
  name: 'plugins/flare/agent.js'
  disabled: false
`

describe('buildOverlayText', () => {
  it('bridge mode disables runners/registry and mounts the bridge by file URL', () => {
    const text = buildOverlayText(target, parseDump(ROWS), { mode: 'bridge', bridgePath: '/opt/dsh-tui/dist/dsh-tui-bridge.mjs' })
    expect(text).toContain("- id: 'headless-runner'\n  disabled: true")
    expect(text).toContain("- id: 'agent-preset-registry'\n  disabled: true")
    expect(text).not.toContain('- id: \'headless-startup\'\n  disabled: true')
    expect(text).toContain("- id: sdk-app-startup")
    expect(text).toContain("name: 'file:///opt/dsh-tui/dist/dsh-tui-bridge.mjs'")
    expect(text).toContain('inject: [sdkAppStartup, loader]')
    expect(text).not.toContain('sdk-jsonrpc-server')
  })
  it('percent-encodes a bridge path that contains URL-significant characters', () => {
    const text = buildOverlayText(target, parseDump(ROWS), {
      mode: 'bridge', bridgePath: '/opt/dsh#1/my build/dsh-tui-bridge.mjs',
    })
    expect(text).toContain("name: 'file:///opt/dsh%231/my%20build/dsh-tui-bridge.mjs'")
    expect(text).not.toContain('dsh#1')
  })
  it('stock mode mounts the stock sdk server instead', () => {
    const text = buildOverlayText(target, parseDump(ROWS), { mode: 'stock' })
    expect(text).toContain("name: '@deepseek-ai/dsh-sdk-jsonrpc-server'")
    expect(text).not.toContain('dsh-tui-bridge')
  })
  it('summarizes disabled and inserted rows for diagnostics', () => {
    const rows = parseDump(ROWS)
    expect(summarizeOverlay(rows, { mode: 'bridge', bridgePath: '/x' })).toEqual({
      disabled: ['headless-runner (@deepseek-ai/dsh-headless)', 'agent-preset-registry (@deepseek-ai/dsh-agent-preset-registry)'],
      inserted: ['sdk-app-startup', 'dsh-tui-bridge'],
      overridden: [],
      ignoredOverrides: [],
    })
    const withStartup = parseDump(ROWS + "- id: sdk-app-startup\n  name: '@deepseek-ai/dsh-sdk-app'\n")
    expect(summarizeOverlay(withStartup, { mode: 'stock' })).toEqual({
      disabled: ['headless-runner (@deepseek-ai/dsh-headless)', 'agent-preset-registry (@deepseek-ai/dsh-agent-preset-registry)'],
      inserted: ['sdk-jsonrpc-server'],
      overridden: [],
      ignoredOverrides: [],
    })
  })
  it('keeps the registry enabled when the profile defines its own presets', () => {
    const rows = parseDump(ROWS + "- id: preset-standard\n  name: '@deepseek-ai/dsh-agent-preset'\n")
    const options = { mode: 'bridge' as const, bridgePath: '/opt/dsh-tui/dist/dsh-tui-bridge.mjs' }
    const text = buildOverlayText(target, rows, options)
    expect(text).not.toContain('agent-preset-registry')
    expect(text).not.toContain('dsh-agent-preset')
    expect(summarizeOverlay(rows, options)).toEqual({
      disabled: ['headless-runner (@deepseek-ai/dsh-headless)'],
      inserted: ['sdk-app-startup', 'dsh-tui-bridge'],
      overridden: [],
      ignoredOverrides: [],
    })
  })
  it('omits the startup row when the profile already has one', () => {
    const withStartup = ROWS + "- id: sdk-app-startup\n  name: '@deepseek-ai/dsh-sdk-app'\n"
    const text = buildOverlayText(target, parseDump(withStartup), { mode: 'stock' })
    expect(text).not.toContain('sdk-app-startup\n      name')
    expect(text).toContain("name: '@deepseek-ai/dsh-sdk-jsonrpc-server'")
  })
})

describe('config overrides', () => {
  it('writes a config entry for a row the profile has, quoting strings and keeping booleans bare', () => {
    const rows = parseDump(WITH_AGENT)
    const text = buildOverlayText(target, rows, {
      mode: 'stock',
      configOverrides: { 'flare-agent': { allowUnsafe: true, loadAgentsMd: false, label: "it's here" } },
    })
    expect(text).toContain([
      "- id: 'flare-agent'",
      '  config:',
      '    allowUnsafe: true',
      '    loadAgentsMd: false',
      "    label: 'it''s here'",
    ].join('\n'))
  })
  it("keeps the row's other config keys when it overrides one (a row patch replaces the whole config)", () => {
    const rows = parseDump(`- id: llm-flare
  name: 'plugins/flare/index.js'
  disabled: false
  config:
    baseURL: http://192.0.2.10:8001
    catalog: flare
`)
    const text = buildOverlayText(target, rows, {
      mode: 'stock',
      configOverrides: { 'llm-flare': { baseURL: 'http://new:9001' } },
    })
    expect(text).toContain([
      "- id: 'llm-flare'",
      '  config:',
      "    baseURL: 'http://new:9001'",
      '    catalog: flare',
    ].join('\n'))
    // The override's key only — `catalog` is preserved, not reported as changed.
    expect(summarizeOverlay(rows, { mode: 'stock', configOverrides: { 'llm-flare': { baseURL: 'http://new:9001' } } }).overridden)
      .toEqual(['llm-flare (baseURL=http://new:9001)'])
  })
  it('preserves typed scalars and nested config verbatim while replacing one key', () => {
    const rows = parseDump(`- id: flare-agent
  name: 'plugins/flare/agent.js'
  disabled: false
  config:
    progressUpdates: false
    retries: 3
    roots:
      - /a
      - /b
    task: !!js ctx.task
`)
    const text = buildOverlayText(target, rows, {
      mode: 'stock',
      configOverrides: { 'flare-agent': { loadAgentsMd: false } },
    })
    expect(text).toContain([
      "- id: 'flare-agent'",
      '  config:',
      '    progressUpdates: false',
      '    retries: 3',
      '    roots:',
      '      - /a',
      '      - /b',
      '    task: !!js ctx.task',
      '    loadAgentsMd: false',
    ].join('\n'))
  })
  it('keeps the blank lines inside a multi-line config value', () => {
    const rows = parseDump(`- id: flare-agent
  name: 'plugins/flare/agent.js'
  disabled: false
  config:
    systemPrompt: |
      line one

      line two
    progressUpdates: false
`)
    const text = buildOverlayText(target, rows, {
      mode: 'stock',
      configOverrides: { 'flare-agent': { loadAgentsMd: false } },
    })
    expect(text).toContain([
      "- id: 'flare-agent'",
      '  config:',
      '    systemPrompt: |',
      '      line one',
      '',
      '      line two',
      '    progressUpdates: false',
      '    loadAgentsMd: false',
    ].join('\n'))
  })
  it('keeps the preserved config when the overridden row is also disabled', () => {
    const rows = parseDump(`- id: agent-preset-registry
  name: '@deepseek-ai/dsh-agent-preset-registry'
  disabled: false
  config:
    strict: true
`)
    const text = buildOverlayText(target, rows, {
      mode: 'bridge',
      bridgePath: '/x',
      configOverrides: { 'agent-preset-registry': { verbose: true } },
    })
    expect(text).toContain([
      "- id: 'agent-preset-registry'",
      '  disabled: true',
      '  config:',
      '    strict: true',
      '    verbose: true',
    ].join('\n'))
    expect(text.match(/agent-preset-registry/g)?.length).toBe(1)
  })
  it('writes no entry for a row the profile does not have and reports it as ignored', () => {
    const rows = parseDump(ROWS)
    const options = { mode: 'bridge' as const, bridgePath: '/x', configOverrides: { 'flare-agent': { allowUnsafe: true } } }
    expect(buildOverlayText(target, rows, options)).not.toContain('flare-agent')
    expect(summarizeOverlay(rows, options)).toEqual({
      disabled: ['headless-runner (@deepseek-ai/dsh-headless)', 'agent-preset-registry (@deepseek-ai/dsh-agent-preset-registry)'],
      inserted: ['sdk-app-startup', 'dsh-tui-bridge'],
      overridden: [],
      ignoredOverrides: ['flare-agent'],
    })
  })
  it('merges an override into the entry of a row the overlay disables', () => {
    const rows = parseDump(ROWS)
    const text = buildOverlayText(target, rows, {
      mode: 'bridge',
      bridgePath: '/x',
      configOverrides: { 'agent-preset-registry': { verbose: true } },
    })
    expect(text).toContain([
      "- id: 'agent-preset-registry'",
      '  disabled: true',
      '  config:',
      '    verbose: true',
    ].join('\n'))
    // Exactly one entry for the row, not two.
    expect(text.match(/agent-preset-registry/g)?.length).toBe(1)
  })
  it('summarizes applied overrides with their keys and values', () => {
    const rows = parseDump(WITH_AGENT)
    const options = { mode: 'stock' as const, configOverrides: { 'flare-agent': { baseURL: 'http://host:8001', retries: 3 } } }
    expect(summarizeOverlay(rows, options).overridden).toEqual([
      'flare-agent (baseURL=http://host:8001, retries=3)',
    ])
  })
  it('splits requested overrides into the applied rows and the unknown ids, sorted', () => {
    const rows = parseDump(WITH_AGENT)
    const resolved = resolveConfigOverrides(rows, {
      mode: 'stock',
      configOverrides: { zzz: { a: 1 }, 'flare-agent': { allowUnsafe: true }, aaa: { b: 2 }, empty: {} },
    })
    expect(resolved.applied).toEqual([{ id: 'flare-agent', config: { allowUnsafe: true } }])
    // `empty` carries no keys, so it is dropped rather than reported as ignored.
    expect(resolved.ignored).toEqual(['aaa', 'zzz'])
  })
  it('applies no overrides when none were requested', () => {
    expect(summarizeOverlay(parseDump(ROWS), { mode: 'stock' })).toMatchObject({ overridden: [], ignoredOverrides: [] })
  })
  it('rejects a credential-bearing endpoint URL in an override', () => {
    const rows = parseDump(WITH_AGENT)
    const options = { mode: 'stock' as const, configOverrides: { 'flare-agent': { baseURL: 'http://operator:pw-marker-999@host:8001' } } }
    expect(() => resolveConfigOverrides(rows, options)).toThrow(/must not embed credentials/)
    expect(() => buildOverlayText(target, rows, options)).toThrow(/must not embed credentials/)
  })
  it('scrubs token shapes out of the override summary shown by /diag and probe', () => {
    const rows = parseDump(WITH_AGENT)
    const options = { mode: 'stock' as const, configOverrides: { 'flare-agent': { apiKey: 'sk-marker-1234567890' } } }
    const overridden = summarizeOverlay(rows, options).overridden
    expect(overridden).toEqual(['flare-agent (apiKey=[redacted])'])
  })
})
