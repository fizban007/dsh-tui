import { describe, expect, it } from 'vitest'
import { buildOverlayText } from '../src/launch/overlay.js'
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
  it('stock mode mounts the stock sdk server instead', () => {
    const text = buildOverlayText(target, parseDump(ROWS), { mode: 'stock' })
    expect(text).toContain("name: '@deepseek-ai/dsh-sdk-jsonrpc-server'")
    expect(text).not.toContain('dsh-tui-bridge')
  })
  it('omits the startup row when the profile already has one', () => {
    const withStartup = ROWS + "- id: sdk-app-startup\n  name: '@deepseek-ai/dsh-sdk-app'\n"
    const text = buildOverlayText(target, parseDump(withStartup), { mode: 'stock' })
    expect(text).not.toContain('sdk-app-startup\n      name')
    expect(text).toContain("name: '@deepseek-ai/dsh-sdk-jsonrpc-server'")
  })
})
