import { readFileSync } from 'node:fs'
import { describe, expect, it, vi } from 'vitest'
import {
  BRIDGE_CAPABILITIES_CHANGED_NOTIFICATION,
  BRIDGE_METHODS,
} from '../src/core/bridge-contract.js'
import {
  advertisedMethods,
  advertisedNotifications,
  bridgeCapabilities,
  probeServiceAvailability,
} from '../src/bridge/capabilities.js'
import {
  BRIDGE_PROTECTED_PLUGINS,
  classifyBundleProtection,
  classifyPluginProtection,
  collectPlugins,
  setBundleEnabled,
  setPluginEnabled,
} from '../src/bridge/plugins.js'
import { SessionController } from '../src/ui/controller.js'
import type { Connection } from '../src/dsh/connection.js'
import { makeFakeConnection as fakeConnection } from './support/fixtures.js'

function sourceOf(relative: string): string {
  return readFileSync(new URL(`../src/${relative}`, import.meta.url), 'utf8')
}

function spyClose(connection: Connection): ReturnType<typeof vi.fn> {
  const close = vi.fn(async () => {})
  ;(connection as unknown as { close: () => Promise<void> }).close = close
  return close
}

function row(overrides: Record<string, unknown>): Record<string, unknown> {
  return {
    entryId: 'include:tool-todo',
    patchId: 'tool-todo',
    moduleName: '@deepseek-ai/dsh-tool-todo',
    enabled: true,
    fiberPhase: 'active',
    ...overrides,
  }
}

function fakePluginManager(rows: unknown[], bundles: unknown[] = [], overrides: Record<string, unknown> = {}) {
  const calls: Array<[string, unknown, unknown?]> = []
  const pm = {
    calls,
    listPlugins: vi.fn(async () => rows),
    listBundles: vi.fn(async () => bundles),
    setPluginEnabled: vi.fn(async (id: string, enabled: boolean) => {
      calls.push(['plugin', id, enabled])
      return { changed: true, application: 'applied' }
    }),
    setBundleEnabled: vi.fn(async (name: string, enabled: boolean) => {
      calls.push(['bundle', name, enabled])
      return { changed: true, application: 'applied' }
    }),
    ...overrides,
  }
  return pm
}

function contextWith(services: Record<string, unknown>): Record<string, unknown> {
  const get = typeof services.get === 'function'
    ? services.get
    : function (this: Record<string, unknown>, name: string) {
      return this[name]
    }
  return {
    ...services,
    get,
  }
}

describe('bridge plugin protection guard', () => {
  it('classifies Tier 0 / Tier 1 / Tier 2 by id AND by module/package specifier', () => {
    expect(BRIDGE_PROTECTED_PLUGINS.locked.ids).toContain('dsh-tui-bridge')
    expect(BRIDGE_PROTECTED_PLUGINS.locked.ids).toContain('agent-loop')
    expect(BRIDGE_PROTECTED_PLUGINS.locked.bundles).toContain('@deepseek-ai/dsh-base')

    // Tier 0: bridge/runtime essentials, DSH management plugins, read-only rows.
    expect(classifyPluginProtection({ id: 'dsh-tui-bridge' }))
      .toEqual({ tier: 'locked', readOnlyReason: 'tui-required' })
    expect(classifyPluginProtection({
      id: 'renamed-bridge-id',
      moduleName: 'file:///tmp/somewhere/dist/dsh-tui-bridge.mjs',
    })).toEqual({ tier: 'locked', readOnlyReason: 'tui-required' })
    expect(classifyPluginProtection({ id: 'agent-loop' })).toMatchObject({ tier: 'locked' })
    expect(classifyPluginProtection({
      id: 'renamed-loop',
      moduleName: '/opt/dsh/node_modules/@deepseek-ai/dsh-agent-loop/lib/index.js',
    })).toEqual({ tier: 'locked', readOnlyReason: 'tui-required' })
    // Case-safe and subpath-safe matching.
    expect(classifyPluginProtection({
      id: 'ALIAS',
      moduleName: '@DEEPSEEK-AI/DSH-AGENT-LOOP',
    })).toMatchObject({ tier: 'locked' })
    expect(classifyPluginProtection({
      id: 'tool-plugin-manager',
      moduleName: '@deepseek-ai/dsh-plugin-manager/tools',
    })).toEqual({ tier: 'optional' })
    expect(classifyPluginProtection({
      id: 'renamed-tool-plugin-manager',
      moduleName: '/opt/dsh/node_modules/@deepseek-ai/dsh-plugin-manager/tools',
    })).toEqual({ tier: 'optional' })
    expect(classifyPluginProtection({ id: 'plugin-manager' })).toMatchObject({ tier: 'locked', readOnlyReason: 'tui-required' })
    expect(classifyPluginProtection({
      id: 'custom-pm',
      moduleName: '@deepseek-ai/dsh-plugin-manager',
    })).toMatchObject({ tier: 'locked', readOnlyReason: 'tui-required' })
    expect(classifyPluginProtection({
      id: 'custom-pm-other',
      moduleName: '@deepseek-ai/dsh-plugin-manager/other',
    })).toMatchObject({ tier: 'locked', readOnlyReason: 'tui-required' })
    expect(classifyPluginProtection({ id: 'renamed-sdk', moduleName: '@deepseek-ai/dsh-sdk-app' }))
      .toMatchObject({ tier: 'locked' })
    for (const id of ['sandbox', 'sandbox-policy', 'approval', 'subprocess', 'fs-sandbox', 'bash-sandbox', 'pwsh-sandbox', 'loader', 'hmr', 'plugin-manager', 'include']) {
      expect(classifyPluginProtection({ id }), id).toMatchObject({ tier: 'locked', readOnlyReason: 'tui-required' })
    }
    // DSH's own readOnlyReason wins when it is one of its known reasons.
    expect(classifyPluginProtection({ id: 'anything', readOnlyReason: 'management-required' }))
      .toEqual({ tier: 'locked', readOnlyReason: 'management-required' })
    expect(classifyPluginProtection({ id: 'anything', readOnlyReason: 'unaddressable' }))
      .toEqual({ tier: 'locked', readOnlyReason: 'unaddressable' })
    expect(classifyPluginProtection({ id: 'anything', readOnlyReason: 'other' }))
      .toEqual({ tier: 'locked', readOnlyReason: 'tui-required' })

    // Tier 1: active model route / adapters / compaction / permission / auth / storage.
    expect(classifyPluginProtection({ id: 'agent-default-model' }))
      .toMatchObject({ tier: 'confirm', confirmReason: expect.stringContaining('model') })
    expect(classifyPluginProtection({
      id: 'renamed-route',
      moduleName: '/w/node_modules/@deepseek-ai/dsh-llm-deepseek-api-key/lib/index.js',
    })).toMatchObject({ tier: 'confirm', confirmReason: expect.stringContaining('model') })
    expect(classifyPluginProtection({ id: 'llm-deepseek-account' })).toMatchObject({ tier: 'confirm' })
    expect(classifyPluginProtection({ id: 'llm-pi-ai' })).toMatchObject({ tier: 'confirm' })
    expect(classifyPluginProtection({
      id: 'renamed-permission',
      moduleName: '@deepseek-ai/dsh-permission-presets',
    })).toMatchObject({ tier: 'confirm', confirmReason: expect.stringContaining('permission') })
    expect(classifyPluginProtection({ id: 'compaction-basic' })).toMatchObject({ tier: 'confirm' })
    expect(classifyPluginProtection({ id: 'deepseek-auth' })).toMatchObject({ tier: 'confirm' })
    expect(classifyPluginProtection({ id: 'credentials' })).toMatchObject({ tier: 'confirm' })
    expect(classifyPluginProtection({ id: 'authorization' })).toMatchObject({ tier: 'confirm' })
    expect(classifyPluginProtection({ id: 'storage-json' })).toMatchObject({ tier: 'confirm' })
    expect(classifyPluginProtection({
      id: 'renamed-flare-agent',
      moduleName: '/repo/plugins/flare/agent.js',
    })).toMatchObject({ tier: 'confirm' })
    expect(classifyPluginProtection({
      id: 'renamed-flare-compaction',
      moduleName: '/repo/plugins/flare/compaction.js',
    })).toMatchObject({ tier: 'confirm' })
    expect(classifyPluginProtection({ id: 'user-questions' })).toMatchObject({ tier: 'confirm' })

    // Tier 2: everything else, including optional tools and user plugins/bundles.
    expect(classifyPluginProtection({ id: 'tool-todo', moduleName: '@deepseek-ai/dsh-tool-todo' }))
      .toEqual({ tier: 'optional' })
    expect(classifyPluginProtection({ id: 'my-plugin', moduleName: '/opt/plugins/my-plugin.js' }))
      .toEqual({ tier: 'optional' })

    // Bundle guard: core bundles and any DSH read-only bundle are locked; optional ones are not.
    for (const name of ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-headless', '@deepseek-ai/dsh-sdk-app', '@deepseek-ai/dsh-web-app']) {
      expect(classifyBundleProtection({ name }), name).toEqual({ tier: 'locked', readOnlyReason: 'tui-required' })
    }
    expect(classifyBundleProtection({ name: '@DeepSeek-AI/DSH-BASE' })).toMatchObject({ tier: 'locked' })
    expect(classifyBundleProtection({ name: 'custom', readOnlyReason: 'management-required' }))
      .toEqual({ tier: 'locked', readOnlyReason: 'management-required' })
    expect(classifyBundleProtection({ name: '@deepseek-ai/dsh-experimental-forge-bundle' }))
      .toEqual({ tier: 'optional' })
  })
})

describe('bridge plugin capability probes', () => {
  it('probes exact callables and advertises plugins verbs/notification honestly', () => {
    const lookup = (services: Record<string, unknown>) => (name: string): unknown => services[name]
    const loaderOnly = probeServiceAvailability(lookup({ loader: { entries() {} } }))
    expect(loaderOnly).toMatchObject({ loader: true, pluginManager: false, pluginManagerBundles: false })
    expect(advertisedMethods(loaderOnly)).toContain('plugins/list')
    expect(advertisedMethods(loaderOnly)).not.toContain('plugins/set-enabled')
    expect(advertisedMethods(loaderOnly)).not.toContain('plugins/set-bundle-enabled')

    const nonCallable = probeServiceAvailability(lookup({
      loader: { entries: 'yes' },
      pluginManager: { listPlugins: {}, setPluginEnabled: true, listBundles() {}, setBundleEnabled() {} },
    }))
    expect(nonCallable.loader).toBe(false)
    expect(nonCallable.pluginManager).toBe(false)
    expect(nonCallable.pluginManagerBundles).toBe(true)
    expect(advertisedMethods(nonCallable)).not.toContain('plugins/list')
    expect(advertisedMethods(nonCallable)).toContain('plugins/set-bundle-enabled')

    const pmOnly = probeServiceAvailability(lookup({
      pluginManager: { listPlugins() {}, setPluginEnabled() {} },
    }))
    expect(pmOnly).toMatchObject({ loader: false, pluginManager: true, pluginManagerBundles: false })
    const pmMethods = advertisedMethods(pmOnly)
    expect(pmMethods).toEqual(expect.arrayContaining(['plugins/list', 'plugins/set-enabled']))
    expect(pmMethods).not.toContain('plugins/set-bundle-enabled')
    expect(advertisedNotifications(pmOnly)).toContain(BRIDGE_CAPABILITIES_CHANGED_NOTIFICATION)

    const full = probeServiceAvailability(lookup({
      loader: { entries() {} },
      pluginManager: {
        listPlugins() {}, setPluginEnabled() {}, listBundles() {}, setBundleEnabled() {},
      },
    }))
    expect(advertisedMethods(full)).toEqual(expect.arrayContaining([
      'plugins/list', 'plugins/set-enabled', 'plugins/set-bundle-enabled',
    ]))
    expect(advertisedMethods({ loader: true, pluginManager: true }).filter(method => method === 'plugins/list'))
      .toEqual(['plugins/list'])

    // bridgeCapabilities accepts a live context and recomputes probes + flare profile bag.
    const caps = bridgeCapabilities(contextWith({
      loader: { entries() {} },
      pluginManager: { listPlugins() {}, setPluginEnabled() {}, listBundles() {}, setBundleEnabled() {} },
      flare: { allowUnsafe: true },
    }))
    expect(caps.methods).toEqual(expect.arrayContaining(['plugins/list', 'plugins/set-enabled', 'plugins/set-bundle-enabled']))
    expect(caps.notifications).toContain(BRIDGE_CAPABILITIES_CHANGED_NOTIFICATION)
    expect(caps.profile).toEqual({ allowUnsafe: true })
    // An availability literal still works exactly as before.
    expect(bridgeCapabilities({ pluginManager: true }).methods)
      .toEqual(expect.arrayContaining(['plugins/list', 'plugins/set-enabled']))
  })
})

describe('collectPlugins (plugins/list)', () => {
  it('uses pluginManager listPlugins/listBundles, classifies, sanitizes and never leaks config/secrets', async () => {
    const rows = [
      row({
        entryId: 'include:dsh-tui-bridge',
        patchId: 'dsh-tui-bridge',
        moduleName: 'file:///repo/dist/dsh-tui-bridge.mjs',
        config: { apiKey: 'sk-secret-bridge' },
      }),
      row({
        entryId: 'include:agent-loop',
        patchId: 'agent-loop',
        moduleName: '@deepseek-ai/dsh-agent-loop',
        config: { secretFlag: true },
      }),
      row({
        entryId: 'include:renamed-route',
        patchId: 'renamed-route',
        moduleName: '@deepseek-ai/dsh-llm-deepseek-api-key',
        meta: {
          title: { en: '\u001b[31mRoute\u001b[0m\u202e' },
          description: { en: `model ${'x'.repeat(700)}` },
        },
      }),
      row({
        entryId: 'include:tool-todo',
        patchId: 'tool-todo',
        moduleName: '@deepseek-ai/dsh-tool-todo',
        enabled: false,
        fiberPhase: null,
        meta: { title: { en: 'Todo' }, description: { en: 'Escaped \u0007\u009b2J description\nline' } },
        env: { TOKEN: 'env-secret-value' },
      }),
      row({
        entryId: 'include:broken',
        patchId: 'broken',
        moduleName: 'user-plugin',
        enabled: true,
        fiberPhase: 'failed',
        diagnostic: `\u001b[31mboom\u0000${'y'.repeat(700)}`,
      }),
      row({
        entryId: 'include:ro',
        moduleName: 'custom-readonly',
        readOnlyReason: 'management-required',
      }),
      row({
        entryId: 'include:custom',
        patchId: 'custom',
        moduleName: 'custom-user-plugin',
        enabled: true,
        fiberPhase: 'active',
      }),
    ]
    const bundles = [
      {
        name: '@deepseek-ai/dsh-base',
        enabled: true,
        installed: true,
        official: true,
        availability: 'installation',
        version: '0.4.0-rc.1',
        meta: {
          title: { en: 'Base \u202e' },
          description: { en: `Core ${'z'.repeat(700)}` },
        },
        rows: [
          { rowId: 'agent-loop', moduleName: '@deepseek-ai/dsh-agent-loop', entryId: 'include:agent-loop' },
          { rowId: 'renamed-route', moduleName: '@deepseek-ai/dsh-llm-deepseek-api-key', entryId: 'include:renamed-route' },
          { rowId: 'tool-todo', moduleName: '@deepseek-ai/dsh-tool-todo', entryId: 'include:tool-todo' },
          { rowId: 'custom', moduleName: 'custom-user-plugin', entryId: 'include:custom' },
        ],
        overrides: ['some-row\u0007'],
      },
      {
        name: '@deepseek-ai/dsh-ro-bundle',
        enabled: false,
        installed: true,
        official: false,
        readOnlyReason: 'management-required',
        error: { code: 'operation-error', diagnostic: '\u001b[31mbroken\u001b[0m' },
        rows: [],
        overrides: [],
      },
    ]
    const pm = fakePluginManager(rows, bundles, {
      setBundleEnabled: vi.fn(async () => ({ changed: true, application: 'applied' })),
    })
    const ctx = contextWith({
      pluginManager: pm,
      loader: { entries() { return [] } },
      hmr: { active: true },
      profileContext: { name: 'dsh-tui' },
    })
    const result = await collectPlugins(ctx)
    expect(result.writable).toBe(true)
    expect(result.hmrActive).toBe(true)
    expect(result.profileName).toBe('dsh-tui')
    expect(result.truncated).toBeUndefined()
    expect(pm.listPlugins).toHaveBeenCalledTimes(1)
    expect(pm.listBundles).toHaveBeenCalledTimes(1)

    const byId = new Map(result.plugins.map(plugin => [plugin.id, plugin]))
    const bridge = byId.get('include:dsh-tui-bridge')
    expect(bridge).toMatchObject({
      id: 'include:dsh-tui-bridge',
      patchId: 'dsh-tui-bridge',
      tier: 'locked',
      readOnlyReason: 'tui-required',
      enabled: true,
      phase: 'active',
      source: 'overlay',
    })
    expect(byId.get('include:agent-loop')).toMatchObject({
      tier: 'locked', readOnlyReason: 'tui-required', source: '@deepseek-ai/dsh-base',
    })
    expect(byId.get('include:renamed-route')).toMatchObject({
      tier: 'confirm',
      title: 'Route',
      confirmReason: expect.stringContaining('model'),
      source: '@deepseek-ai/dsh-base',
    })
    expect(byId.get('include:renamed-route')?.description?.length).toBeLessThanOrEqual(500)
    expect(byId.get('include:tool-todo')).toMatchObject({
      enabled: false, phase: 'disabled', tier: 'optional', source: '@deepseek-ai/dsh-base',
    })
    expect(byId.get('include:tool-todo')?.title).toBe('Todo')
    expect(byId.get('include:broken')).toMatchObject({
      tier: 'optional', phase: 'failed', source: 'profile',
    })
    expect(byId.get('include:broken')?.error?.length).toBeLessThanOrEqual(500)
    expect(byId.get('include:ro')).toMatchObject({
      tier: 'locked', readOnlyReason: 'management-required',
    })
    expect(byId.get('include:custom')).toMatchObject({ tier: 'optional', source: '@deepseek-ai/dsh-base' })

    const base = result.bundles.find(bundle => bundle.name === '@deepseek-ai/dsh-base')
    expect(base).toMatchObject({
      name: '@deepseek-ai/dsh-base',
      enabled: true,
      installed: true,
      official: true,
      availability: 'installation',
      version: '0.4.0-rc.1',
      tier: 'locked',
      readOnlyReason: 'tui-required',
      rowIds: ['agent-loop', 'renamed-route', 'tool-todo', 'custom'],
      overrides: ['some-row'],
    })
    expect(base?.title).toBe('Base')
    expect(base?.description?.length).toBeLessThanOrEqual(500)
    const roBundle = result.bundles.find(bundle => bundle.name === '@deepseek-ai/dsh-ro-bundle')
    expect(roBundle).toMatchObject({
      tier: 'locked', readOnlyReason: 'management-required', error: 'operation-error: broken',
    })

    const serialized = JSON.stringify(result)
    expect(serialized).not.toContain('sk-secret-bridge')
    expect(serialized).not.toContain('secretFlag')
    expect(serialized).not.toContain('env-secret-value')
    expect(serialized).not.toContain('apiKey')
    expect(serialized).not.toContain('\u001b')
    expect(serialized).not.toContain('\u202e')
    expect(serialized).not.toContain('\u0007')
    expect(serialized).not.toContain('\u0000')
  })

  it('caps list sizes and reports truncation flags', async () => {
    const rows = Array.from({ length: 300 }, (_, index) => row({
      entryId: `include:p${index}`,
      patchId: `p${index}`,
      moduleName: `plugin-${index}`,
    }))
    const bundles = Array.from({ length: 80 }, (_, index) => ({
      name: `bundle-${index}`,
      enabled: false,
      installed: true,
      official: false,
      rows: [],
      overrides: [],
    }))
    const pm = fakePluginManager(rows, bundles)
    const result = await collectPlugins(contextWith({ pluginManager: pm }))
    expect(result.plugins).toHaveLength(256)
    expect(result.bundles).toHaveLength(64)
    expect(result.truncated).toEqual({ plugins: true, bundles: true })
  })

  it('normalizes installation-shipped optional bundles as installed while keeping on-demand bundles missing', async () => {
    const pm = fakePluginManager([], [
      {
        name: '@deepseek-ai/dsh-timeline', enabled: false, installed: false, official: true,
        availability: 'installation', rows: [], overrides: [],
      },
      {
        name: '@deepseek-ai/dsh-on-demand', enabled: false, installed: false, official: true,
        availability: 'on-demand', rows: [], overrides: [],
      },
    ])
    const result = await collectPlugins(contextWith({ pluginManager: pm }))
    expect(result.bundles.find(bundle => bundle.name === '@deepseek-ai/dsh-timeline')).toMatchObject({
      enabled: false, installed: true, availability: 'installation',
    })
    expect(result.bundles.find(bundle => bundle.name === '@deepseek-ai/dsh-on-demand')).toMatchObject({
      enabled: false, installed: false, availability: 'on-demand',
    })
  })

  it('falls back to read-only loader.entries() when pluginManager is absent', async () => {
    const entries = [
      {
        id: 'include:agent-loop',
        options: { id: 'agent-loop', name: '@deepseek-ai/dsh-agent-loop', config: { secret: 'hidden' } },
        disabled: false,
        fiber: { state: 2 },
      },
      {
        id: 'include:tool-todo',
        options: { id: 'tool-todo', name: '@deepseek-ai/dsh-tool-todo' },
        disabled: true,
      },
      {
        id: 'include:dsh-tui-bridge',
        options: { id: 'dsh-tui-bridge', name: '/tmp/dist/dsh-tui-bridge.mjs' },
        disabled: false,
        fiber: { state: 2 },
      },
      {
        id: 'group',
        options: { id: 'group', name: 'some-group', group: true },
        disabled: false,
      },
    ]
    function* entriesGenerator() {
      yield* entries
    }
    const ctx = contextWith({
      loader: { entries: entriesGenerator },
      profileContext: { name: 'old-profile' },
    })
    const result = await collectPlugins(ctx)
    expect(result.writable).toBe(false)
    expect(result.hmrActive).toBe(false)
    expect(result.profileName).toBe('old-profile')
    expect(result.bundles).toEqual([])
    expect(result.truncated).toBeUndefined()
    expect(result.plugins).toHaveLength(3)
    const byId = new Map(result.plugins.map(plugin => [plugin.id, plugin]))
    expect(byId.get('include:agent-loop')).toMatchObject({
      name: '@deepseek-ai/dsh-agent-loop',
      enabled: true,
      phase: 'active',
      tier: 'locked',
      readOnlyReason: 'tui-required',
      source: 'profile',
    })
    expect(byId.get('include:tool-todo')).toMatchObject({
      enabled: false, phase: 'disabled', tier: 'optional',
    })
    expect(byId.get('include:dsh-tui-bridge')).toMatchObject({
      tier: 'locked', source: 'overlay',
    })
    // Loader fallback rows never expose the raw entry config.
    expect(JSON.stringify(result)).not.toContain('hidden')
    expect(JSON.stringify(result)).not.toContain('secret')

    const noLoader = await collectPlugins(contextWith({}))
    expect(noLoader).toMatchObject({ writable: false, hmrActive: false, bundles: [], plugins: [] })
  })

  it('reports hmrActive false for a disabled or absent hmr service', async () => {
    const pm = fakePluginManager([row({ entryId: 'include:tool-todo' })])
    expect((await collectPlugins(contextWith({ pluginManager: pm, hmr: { active: false } }))).hmrActive).toBe(false)
    expect((await collectPlugins(contextWith({ pluginManager: pm }))).hmrActive).toBe(false)
    expect((await collectPlugins(contextWith({ pluginManager: pm, get: (name: string) => name === 'hmr' ? { runExclusive() {} } : undefined }))).hmrActive)
      .toBe(true)
  })
})

describe('setPluginEnabled and setBundleEnabled RPCs', () => {
  it('refuses locked entries/bundles, unconfirmed Tier 1 disables, invalid params and unknown targets', async () => {
    const rows = [
      row({
        entryId: 'include:dsh-tui-bridge',
        patchId: 'dsh-tui-bridge',
        moduleName: 'file:///repo/dist/dsh-tui-bridge.mjs',
      }),
      row({
        entryId: 'include:renamed-loop',
        patchId: 'renamed-loop',
        moduleName: '@DEEPSEEK-AI/DSH-AGENT-LOOP',
      }),
      row({
        entryId: 'include:ro-renamed',
        patchId: 'ro-renamed',
        moduleName: 'custom-readonly',
        readOnlyReason: 'management-required',
      }),
      row({
        entryId: 'include:agent-default-model',
        patchId: 'agent-default-model',
        moduleName: 'renamed-model-adapter',
      }),
      row({
        entryId: 'include:renamed-perm',
        patchId: 'renamed-perm',
        moduleName: '@deepseek-ai/dsh-permission-presets',
      }),
      row({
        entryId: 'include:tool-todo',
        patchId: 'tool-todo',
        moduleName: '@deepseek-ai/dsh-tool-todo',
      }),
    ]
    const bundles = [
      {
        name: '@deepseek-ai/dsh-base', enabled: true, installed: true, official: true,
        rows: [], overrides: [],
      },
      {
        name: '@deepseek-ai/dsh-ro', enabled: false, installed: true, official: false,
        readOnlyReason: 'management-required', rows: [], overrides: [],
      },
      {
        name: '@deepseek-ai/dsh-experimental-forge-bundle', enabled: false, installed: true, official: true,
        rows: [], overrides: [],
      },
    ]
    const pm = fakePluginManager(rows, bundles)
    const ctx = contextWith({
      pluginManager: pm,
      loader: { entries() { return [] } },
      hmr: { active: true },
      profileContext: { name: 'dsh-tui' },
    })

    await expect(setPluginEnabled(ctx, { entryId: 'include:dsh-tui-bridge', enabled: false }))
      .rejects.toThrow(/locked/)
    await expect(setPluginEnabled(ctx, { entryId: 'dsh-tui-bridge', enabled: true }))
      .rejects.toThrow(/locked/)
    await expect(setPluginEnabled(ctx, { entryId: 'include:renamed-loop', enabled: false }))
      .rejects.toThrow(/locked/)
    await expect(setPluginEnabled(ctx, { entryId: 'include:ro-renamed', enabled: false }))
      .rejects.toThrow(/locked/)
    await expect(setPluginEnabled(ctx, { entryId: 'include:agent-default-model', enabled: false }))
      .rejects.toThrow(/confirm/i)
    await expect(setPluginEnabled(ctx, { entryId: 'include:agent-default-model', enabled: false, confirm: false }))
      .rejects.toThrow(/confirm/i)
    await expect(setPluginEnabled(ctx, { entryId: 'include:renamed-perm', enabled: false }))
      .rejects.toThrow(/confirm/i)
    expect(pm.calls).toEqual([])

    // Validation and unknown-target refusals never reach the manager.
    await expect(setPluginEnabled(ctx, null)).rejects.toThrow(/params object/)
    await expect(setPluginEnabled(ctx, {})).rejects.toThrow(/entryId/)
    await expect(setPluginEnabled(ctx, { entryId: '   ', enabled: true })).rejects.toThrow(/entryId/)
    await expect(setPluginEnabled(ctx, { entryId: 'include:tool-todo', enabled: 'yes' })).rejects.toThrow(/enabled/)
    await expect(setPluginEnabled(ctx, { entryId: 'include:tool-todo', enabled: true, confirm: 'yes' })).rejects.toThrow(/confirm/)
    await expect(setPluginEnabled(ctx, { entryId: 'include:missing', enabled: false })).rejects.toThrow(/unknown plugin/)
    expect(pm.calls).toEqual([])

    await expect(setBundleEnabled(ctx, { name: '@deepseek-ai/dsh-base', enabled: false }))
      .rejects.toThrow(/locked/)
    await expect(setBundleEnabled(ctx, { name: '@deepseek-ai/dsh-base', enabled: true }))
      .rejects.toThrow(/locked/)
    await expect(setBundleEnabled(ctx, { name: '@deepseek-ai/dsh-ro', enabled: false }))
      .rejects.toThrow(/locked/)
    await expect(setBundleEnabled(ctx, { name: '@deepseek-ai/dsh-missing', enabled: true }))
      .rejects.toThrow(/unknown bundle/)
    await expect(setBundleEnabled(ctx, { name: '', enabled: true })).rejects.toThrow(/name/)
    await expect(setBundleEnabled(ctx, { name: 'x', enabled: 1 })).rejects.toThrow(/enabled/)
    expect(pm.calls).toEqual([])

    // Missing service callables report clearly instead of half-mutating.
    const noManager = contextWith({})
    await expect(setPluginEnabled(noManager, { entryId: 'x', enabled: true }))
      .rejects.toThrow(/pluginManager/)
    await expect(setBundleEnabled(noManager, { name: 'x', enabled: true }))
      .rejects.toThrow(/pluginManager/)
    const listOnly = contextWith({ pluginManager: { listPlugins: async () => rows } })
    await expect(setPluginEnabled(listOnly, { entryId: 'include:tool-todo', enabled: false }))
      .rejects.toThrow(/pluginManager/)
    await expect(setBundleEnabled(contextWith({
      pluginManager: { listBundles: async () => bundles, setPluginEnabled() {}, listPlugins: async () => rows },
    }), { name: '@deepseek-ai/dsh-experimental-forge-bundle', enabled: true }))
      .rejects.toThrow(/bundle support/)
  })

  it('delegates allowed mutations, requires confirm for Tier 1 disables, returns fresh capabilities and sanitized warnings', async () => {
    const rows = [
      row({
        entryId: 'include:agent-default-model',
        patchId: 'agent-default-model',
        moduleName: '@deepseek-ai/dsh-agent-default-model',
      }),
      row({
        entryId: 'include:tool-todo',
        patchId: 'tool-todo',
        moduleName: '@deepseek-ai/dsh-tool-todo',
      }),
    ]
    const bundles = [
      { name: '@deepseek-ai/dsh-experimental-forge-bundle', enabled: false, installed: true, official: true, rows: [], overrides: [] },
    ]
    let bundleMethods = false
    const bundleSpy = vi.fn(async () => ({ changed: true, application: 'restart-required', restartReason: 'no-hmr' }))
    const pm: Record<string, unknown> = {
      listPlugins: async () => rows,
      setPluginEnabled: vi.fn(async (id: string, enabled: boolean) => {
        // Simulate bundle support appearing after a hot reload; the result must carry
        // fresh capabilities recomputed from the live context, not the pre-call snapshot.
        if (!bundleMethods) {
          bundleMethods = true
          pm.listBundles = async () => bundles
          pm.setBundleEnabled = bundleSpy
        }
        return {
          changed: true,
          application: 'applied',
          warnings: ['\u001b[31mcareful\u0007 warning'],
        }
      }),
    }
    const ctx = contextWith({ pluginManager: pm, hmr: { active: true }, profileContext: { name: 'dsh-tui' } })

    await expect(setPluginEnabled(ctx, { entryId: 'include:agent-default-model', enabled: false, confirm: true }))
      .resolves.toMatchObject({ ok: true, changed: true, application: 'applied' })
    expect(pm.setPluginEnabled).toHaveBeenCalledWith('include:agent-default-model', false)
    const off = await setPluginEnabled(ctx, { entryId: 'include:tool-todo', enabled: false })
    expect(pm.setPluginEnabled).toHaveBeenLastCalledWith('include:tool-todo', false)
    expect(off).toMatchObject({
      ok: true,
      changed: true,
      application: 'applied',
      warnings: ['careful warning'],
    })
    expect(off.capabilities.methods).toEqual(expect.arrayContaining([
      'plugins/list', 'plugins/set-enabled', 'plugins/set-bundle-enabled',
    ]))
    expect(off.capabilities.notifications).toContain(BRIDGE_CAPABILITIES_CHANGED_NOTIFICATION)

    const enabled = await setPluginEnabled(ctx, { entryId: 'tool-todo', enabled: true })
    expect(enabled.ok).toBe(true)
    expect(pm.setPluginEnabled).toHaveBeenLastCalledWith('include:tool-todo', true)

    const bundle = await setBundleEnabled(ctx, { name: '@deepseek-ai/dsh-experimental-forge-bundle', enabled: false })
    expect(bundle).toMatchObject({
      ok: true,
      changed: true,
      application: 'restart-required',
      restartReason: 'no-hmr',
    })
    expect(bundle.capabilities.methods).toEqual(expect.arrayContaining([
      'plugins/list', 'plugins/set-enabled', 'plugins/set-bundle-enabled',
    ]))
    const bundleOn = await setBundleEnabled(ctx, { name: '@deepseek-ai/dsh-experimental-forge-bundle', enabled: true })
    expect(bundleOn.application).toBe('restart-required')
    expect(bundleSpy).toHaveBeenCalledWith('@deepseek-ai/dsh-experimental-forge-bundle', true)
  })

  it('treats an unrecognized mutation application as applied for a no-op and failed only with an error', async () => {
    const rows = [row({ entryId: 'include:tool-todo', patchId: 'tool-todo', moduleName: '@deepseek-ai/dsh-tool-todo' })]
    let resultShape: Record<string, unknown> = { changed: false }
    const pm = fakePluginManager(rows, [], {
      setPluginEnabled: vi.fn(async () => resultShape),
    })
    const ctx = contextWith({ pluginManager: pm, profileContext: { name: 'dsh-tui' } })
    const noop = await setPluginEnabled(ctx, { entryId: 'include:tool-todo', enabled: false })
    expect(noop).toMatchObject({ ok: true, changed: false, application: 'applied' })
    expect(noop.error).toBeUndefined()
    resultShape = { changed: false, error: { code: 'operation-error', diagnostic: 'disk full' } }
    const failed = await setPluginEnabled(ctx, { entryId: 'include:tool-todo', enabled: false })
    expect(failed).toMatchObject({
      ok: true, changed: false, application: 'failed', error: 'operation-error: disk full',
    })
  })
})

describe('SessionController plugins + live capabilities refresh', () => {
  it('applies dsh-tui/capabilities-changed live (methods, profile, native commands, skills hook)', () => {
    const { connection, notify } = fakeConnection({}, { methods: ['session/cancel'] })
    const controller = new SessionController(connection)
    const originalReady = controller.profile.onSessionReady
    const ready = vi.fn()
    controller.profile.onSessionReady = ready
    try {
      notify('dsh-tui/capabilities-changed', {
        version: 1,
        methods: ['session/cancel', 'plugins/list', 'dst/skills'],
        profile: { allowUnsafe: true },
        nativeCommands: ['/plan', '/compact'],
      })
      let state = controller.getSnapshot()
      expect(state.bridgeMethods).toEqual(['session/cancel', 'plugins/list', 'dst/skills'])
      expect(state.bridgeProfile).toEqual({ allowUnsafe: true })
      expect([...(controller.nativeCommandNames() ?? [])]).toEqual(['/plan', '/compact'])
      expect(ready).toHaveBeenCalledTimes(1)

      // initialize-shaped envelope: clears the profile bag when absent and replaces native commands.
      notify('dsh-tui/capabilities-changed', {
        capabilities: { dshTui: { version: 1, methods: ['session/cancel', 'plugins/list'] } },
        nativeCommands: [],
      })
      state = controller.getSnapshot()
      expect(state.bridgeMethods).toEqual(['session/cancel', 'plugins/list'])
      expect(state.bridgeProfile).toBeUndefined()
      expect(controller.nativeCommandNames()?.size).toBe(0)
      expect(ready).toHaveBeenCalledTimes(2)

      // Any methods change re-runs the profile's session-ready hook: dynamic features such
      // as dsh-timeline appear/disappear live through the same capability refresh.
      const callsBefore = ready.mock.calls.length
      notify('dsh-tui/capabilities-changed', {
        dshTui: { version: 1, methods: ['session/cancel', 'plugins/list', 'plugins/set-enabled'] },
      })
      state = controller.getSnapshot()
      expect(state.bridgeMethods).toContain('plugins/set-enabled')
      expect(ready).toHaveBeenCalledTimes(callsBefore + 1)
    } finally {
      controller.profile.onSessionReady = originalReady
    }
  })

  it('guards controller plugin mutations while busy and applies returned capabilities immediately', async () => {
    const freshCapabilities = {
      version: 1,
      methods: ['session/cancel', 'plugins/list', 'plugins/set-enabled', 'plugins/set-bundle-enabled'],
      profile: { allowUnsafe: true },
    }
    const { connection, notify, calls } = fakeConnection({
      'plugins/list': () => ({ writable: true, hmrActive: true, bundles: [], plugins: [] }),
      'plugins/set-enabled': (params: any) => {
        expect(params).toEqual({ entryId: 'tool-todo', enabled: false, confirm: true })
        return { ok: true, changed: true, application: 'applied', capabilities: freshCapabilities }
      },
      'plugins/set-bundle-enabled': (params: any) => {
        expect(params).toEqual({ name: 'some-bundle', enabled: true })
        return {
          ok: true, changed: true, application: 'restart-required', restartReason: 'no-hmr',
          capabilities: { version: 1, methods: ['session/cancel', 'plugins/list', 'plugins/set-enabled', 'plugins/set-bundle-enabled'] },
        }
      },
    }, { methods: ['session/cancel', 'plugins/list', 'plugins/set-enabled', 'plugins/set-bundle-enabled'] })
    const controller = new SessionController(connection)
    await expect(controller.listPlugins()).resolves.toMatchObject({ writable: true, plugins: [] })
    const mutated = await controller.setPluginEnabled('tool-todo', false, { confirm: true })
    expect(mutated).toMatchObject({ ok: true, changed: true, application: 'applied' })
    expect(controller.getSnapshot().bridgeMethods).toEqual(freshCapabilities.methods)
    expect(controller.getSnapshot().bridgeProfile).toEqual({ allowUnsafe: true })
    const bundleRes = await controller.setBundleEnabled('some-bundle', true)
    expect(bundleRes).toMatchObject({ application: 'restart-required', restartReason: 'no-hmr' })
    expect(calls.find(call => call[0] === 'plugins/set-bundle-enabled')?.[1])
      .toEqual({ name: 'some-bundle', enabled: true })

    // Reads stay available while a turn runs; mutations are refused.
    const sessionId = controller.getSnapshot().sessionId
    notify('session.status', { sessionId, status: 'running' })
    expect(controller.getSnapshot().inFlight).toBe(true)
    await expect(controller.listPlugins()).resolves.toMatchObject({ writable: true })
    await expect(controller.setPluginEnabled('tool-todo', true)).rejects.toThrow(/turn is running/)
    await expect(controller.setBundleEnabled('some-bundle', false)).rejects.toThrow(/turn is running/)

    // Switching and connecting both refuse mutations before any RPC.
    controller.profileHost.set({ status: 'idle', inFlight: false, switching: true })
    await expect(controller.setPluginEnabled('tool-todo', true)).rejects.toThrow(/switch/i)
    const pending = SessionController.pending(fakeConnection().connection.profile)
    await expect(pending.setPluginEnabled('x', true)).rejects.toThrow(/connecting/i)
    await expect(pending.setBundleEnabled('x', true)).rejects.toThrow(/connecting/i)

    const bare = fakeConnection({}, { methods: ['session/cancel'] })
    const bareController = new SessionController(bare.connection)
    await expect(bareController.listPlugins()).rejects.toThrow(/not supported/)
    await expect(bareController.setPluginEnabled('x', true)).rejects.toThrow(/not advertised/)
    await expect(bareController.setBundleEnabled('x', true)).rejects.toThrow(/not advertised/)
  })

  it('wires the bridge handlers, busy guard, notification and config-reload listener; tui supplies reconnectFactory', () => {
    const bridge = sourceOf('bridge/plugin.ts')
    expect(bridge).toContain('case BRIDGE_METHODS.pluginsList: return await collectPlugins(this.ctxRef)')
    expect(bridge).toContain('case BRIDGE_METHODS.pluginsSetEnabled:')
    expect(bridge).toContain('case BRIDGE_METHODS.pluginsSetBundleEnabled:')
    expect(bridge).toContain('hasActiveTurn()')
    expect(bridge).toContain('BRIDGE_CAPABILITIES_CHANGED_NOTIFICATION')
    expect(bridge).toContain("ctx.on('app-boot/config-reload', onConfigReload)")
    expect(bridge).toContain('isMutatingPlugins()')
    const tui = sourceOf('tui.tsx')
    expect(tui).toContain('reconnectFactory: () => startConnection()')
    expect(tui).toContain('signal: ownAbort.signal')
    expect(bridgeCapabilities({ loader: true }).methods).toContain('plugins/list')
  })
})

describe('SessionController.reconnect seam', () => {
  it('happy path: detaches/closes old connection, binds new, refreshes capabilities/route and resumes session', async () => {
    const oldFake = fakeConnection({}, { methods: ['session/cancel'] })
    const oldClose = spyClose(oldFake.connection)
    const newFake = fakeConnection({
      'session/resume': () => ({}),
      'llm/model': () => ({ provider: 'new-provider', id: 'new-model', name: 'new-model', contextWindow: 1000 }),
    }, { methods: ['session/cancel', 'session/resume', 'llm/model', 'plugins/list'] })
    ;(newFake.connection as unknown as { route: unknown }).route = { provider: 'new-provider', model: 'new-model' }
    const newClose = spyClose(newFake.connection)
    let factoryCalls = 0
    const controller = new SessionController(oldFake.connection, {
      reconnectFactory: async () => {
        factoryCalls += 1
        return newFake.connection
      },
    })
    const oldId = controller.getSnapshot().sessionId
    const cwdBefore = controller.getSnapshot().cwd
    oldFake.notify('session.event', {
      sessionId: oldId,
      event: { type: 'session/title', data: { title: 'keep me' } },
    })
    expect(controller.getSnapshot().hasEvents).toBe(true)
    const originalReady = controller.profile.onSessionReady
    const ready = vi.fn()
    controller.profile.onSessionReady = ready
    try {
      const result = await controller.reconnect()
      expect(result).toEqual({ ok: true, resumedSessionId: oldId })
      expect(factoryCalls).toBe(1)
      expect(oldClose).toHaveBeenCalledTimes(1)
      expect(newClose).not.toHaveBeenCalled()
      expect(newFake.calls.find(call => call[0] === 'session/resume'))
        .toEqual(['session/resume', { sessionId: oldId }])
      const state = controller.getSnapshot()
      expect(state.sessionId).toBe(oldId)
      expect(state.title).toBe('keep me')
      expect(state.hasEvents).toBe(true)
      expect(state.bridgeMethods).toEqual(expect.arrayContaining(['session/resume', 'plugins/list']))
      expect(state.route).toEqual({ provider: 'new-provider', model: 'new-model' })
      expect(state.cwd).toBe(cwdBefore)
      expect(state.switching).toBe(false)
      expect(ready).toHaveBeenCalledTimes(1)
    } finally {
      controller.profile.onSessionReady = originalReady
    }
  })

  it('empty session: creates a fresh session without session/resume and triggers onSessionReady', async () => {
    const oldFake = fakeConnection({}, { methods: ['session/cancel'] })
    const oldClose = spyClose(oldFake.connection)
    const newFake = fakeConnection({}, { methods: ['session/cancel', 'plugins/list'] })
    const controller = new SessionController(oldFake.connection, false, {
      reconnectFactory: async () => newFake.connection,
    })
    const oldId = controller.getSnapshot().sessionId
    expect(controller.getSnapshot().hasEvents).toBe(false)
    const originalReady = controller.profile.onSessionReady
    const ready = vi.fn()
    controller.profile.onSessionReady = ready
    try {
      const result = await controller.reconnect()
      expect(result).toEqual({ ok: true })
      expect(oldClose).toHaveBeenCalledTimes(1)
      expect(newFake.calls.some(call => call[0] === 'session/resume')).toBe(false)
      const state = controller.getSnapshot()
      expect(state.sessionId).not.toBe(oldId)
      expect(state.hasEvents).toBe(false)
      expect(state.title).toBe('')
      expect(state.items.filter(item => item.kind === 'banner')).toHaveLength(1)
      expect(state.items).toHaveLength(1)
      expect(state.bridgeMethods).toEqual(expect.arrayContaining(['plugins/list']))
      expect(state.switching).toBe(false)
      expect(ready).toHaveBeenCalledTimes(1)
    } finally {
      controller.profile.onSessionReady = originalReady
    }
  })

  it('succeeds after a prior child exit/crash (childTerminated only belonged to the old child)', async () => {
    const oldFake = fakeConnection({}, { methods: ['session/cancel'] })
    const oldClose = spyClose(oldFake.connection)
    const newFake = fakeConnection({ 'session/resume': () => ({}) }, {
      methods: ['session/cancel', 'session/resume'],
    })
    const controller = new SessionController(oldFake.connection, {
      reconnectFactory: async () => newFake.connection,
    })
    const oldId = controller.getSnapshot().sessionId
    oldFake.notify('session.event', {
      sessionId: oldId,
      event: { type: 'session/title', data: { title: 'survive exit' } },
    })
    oldFake.exit({ code: 1, signal: null })
    expect(controller.getSnapshot().programOutcome).toMatchObject({ state: 'error' })
    const result = await controller.reconnect()
    expect(result).toEqual({ ok: true, resumedSessionId: oldId })
    expect(oldClose).toHaveBeenCalledTimes(1)
    expect(newFake.calls.find(call => call[0] === 'session/resume'))
      .toEqual(['session/resume', { sessionId: oldId }])
    expect(controller.getSnapshot().sessionId).toBe(oldId)
    expect(controller.getSnapshot().programOutcome).toBeUndefined()
    expect(controller.getSnapshot().switching).toBe(false)
  })

  it('preserves the resumed session model route over the fresh connection default', async () => {
    const oldFake = fakeConnection({}, { methods: ['session/cancel'] })
    spyClose(oldFake.connection)
    const newFake = fakeConnection({
      'session/resume': () => ({}),
      'session/set-config': (params: any) => {
        expect(params).toEqual({ sessionId: oldId })
        return { selection: { provider: 'flare', model: 'override-model', reasoningEffort: 'high' } }
      },
    }, { methods: ['session/cancel', 'session/resume', 'session/set-config'] })
    ;(newFake.connection as unknown as { route: unknown }).route = { provider: 'flare', model: 'fresh-default' }
    const controller = new SessionController(oldFake.connection, {
      reconnectFactory: async () => newFake.connection,
    })
    const oldId = controller.getSnapshot().sessionId
    oldFake.notify('session.event', {
      sessionId: oldId,
      event: { type: 'session/title', data: { title: 'route override' } },
    })
    const result = await controller.reconnect()
    expect(result).toEqual({ ok: true, resumedSessionId: oldId })
    expect(newFake.calls.find(call => call[0] === 'session/set-config'))
      .toEqual(['session/set-config', { sessionId: oldId }])
    expect(controller.getSnapshot().route)
      .toEqual({ provider: 'flare', model: 'override-model', reasoningEffort: 'high' })
  })

  it('refuses while inFlight/switching/connecting or without a reconnectFactory', async () => {
    const oldFake = fakeConnection({}, { methods: ['session/cancel'] })
    const oldClose = spyClose(oldFake.connection)
    const newFake = fakeConnection({}, { methods: ['session/cancel'] })
    const factory = vi.fn(async () => newFake.connection)
    const controller = new SessionController(oldFake.connection, { reconnectFactory: factory })

    const sessionId = controller.getSnapshot().sessionId
    oldFake.notify('session.status', { sessionId, status: 'running' })
    const busy = await controller.reconnect()
    expect(busy.ok).toBe(false)
    expect(busy.error).toMatch(/turn is running/i)
    expect(factory).not.toHaveBeenCalled()
    expect(oldClose).not.toHaveBeenCalled()
    expect(controller.getSnapshot().switching).toBe(false)

    controller.profileHost.set({ status: 'idle', inFlight: false, switching: true })
    const switching = await controller.reconnect()
    expect(switching.ok).toBe(false)
    expect(switching.error).toMatch(/switch/i)
    expect(factory).not.toHaveBeenCalled()
    controller.profileHost.set({ switching: false })

    const pending = SessionController.pending(fakeConnection().connection.profile, { reconnectFactory: factory })
    const connecting = await pending.reconnect()
    expect(connecting.ok).toBe(false)
    expect(connecting.error).toMatch(/connecting/i)
    expect(factory).not.toHaveBeenCalled()
    expect(pending.getSnapshot().switching).toBe(false)

    const bare = new SessionController(fakeConnection().connection)
    const unavailable = await bare.reconnect()
    expect(unavailable.ok).toBe(false)
    expect(unavailable.error).toMatch(/configured/i)
  })

  it('isolates stale old-connection notifications and exit/close from the new session', async () => {
    const oldFake = fakeConnection({}, { methods: ['session/cancel'] })
    const oldClose = spyClose(oldFake.connection)
    const newFake = fakeConnection({ 'session/resume': () => ({}) }, {
      methods: ['session/cancel', 'session/resume'],
    })
    const controller = new SessionController(oldFake.connection, {
      reconnectFactory: async () => newFake.connection,
    })
    const oldId = controller.getSnapshot().sessionId
    oldFake.notify('session.event', {
      sessionId: oldId,
      event: { type: 'session/title', data: { title: 'before' } },
    })
    const result = await controller.reconnect()
    expect(result.ok).toBe(true)
    expect(oldClose).toHaveBeenCalledTimes(1)

    // Late notifications and an exit from the old connection must be ignored.
    const afterReconnect = controller.getSnapshot()
    const itemCount = afterReconnect.items.length
    oldFake.notify('dsh-tui/capabilities-changed', { methods: ['evil'] })
    oldFake.notify('session.status', { sessionId: oldId, status: 'running' })
    oldFake.notify('session.event', { sessionId: oldId, event: { type: 'error', data: { message: 'stale' } } })
    oldFake.exit({ code: 1, signal: null })
    const state = controller.getSnapshot()
    expect(state.bridgeMethods).toEqual(['session/cancel', 'session/resume'])
    expect(state.inFlight).toBe(false)
    expect(state.status).toBe('idle')
    expect(state.items.length).toBe(itemCount)
    expect(state.programOutcome).toBeUndefined()
    expect(state.switching).toBe(false)

    // The new connection's handlers are live.
    newFake.notify('dsh-tui/capabilities-changed', {
      methods: ['session/cancel', 'session/resume', 'plugins/list'],
      nativeCommands: ['/plan'],
    })
    expect(controller.getSnapshot().bridgeMethods).toContain('plugins/list')
    expect([...(controller.nativeCommandNames() ?? [])]).toEqual(['/plan'])
  })

  it('recovers from factory and session/resume failures without leaving switching stuck', async () => {
    const oldFake = fakeConnection({}, { methods: ['session/cancel'] })
    const oldClose = spyClose(oldFake.connection)
    const newFake = fakeConnection({ 'session/resume': () => ({}) }, {
      methods: ['session/cancel', 'session/resume'],
    })
    let fail = true
    const controller = new SessionController(oldFake.connection, {
      reconnectFactory: async () => {
        if (fail) throw new Error('spawn exploded')
        return newFake.connection
      },
    })
    const oldId = controller.getSnapshot().sessionId
    oldFake.notify('session.event', {
      sessionId: oldId,
      event: { type: 'session/title', data: { title: 'recover me' } },
    })
    const first = await controller.reconnect()
    expect(first.ok).toBe(false)
    expect(first.error).toContain('spawn exploded')
    expect(oldClose).toHaveBeenCalledTimes(1)
    expect(controller.getSnapshot().switching).toBe(false)
    expect(controller.getSnapshot().status).toBe('idle')
    expect(controller.getSnapshot().inFlight).toBe(false)
    expect((controller as unknown as { childTerminated: boolean }).childTerminated).toBe(true)
    expect(controller.getSnapshot().items.some(item =>
      item.kind === 'notice' && item.style === 'err' && item.text.includes('reconnect failed: spawn exploded'))).toBe(true)
    expect(controller.getSnapshot().programOutcome).toMatchObject({
      state: 'error', msg: expect.stringContaining('spawn exploded'),
    })

    fail = false
    const second = await controller.reconnect()
    expect(second).toEqual({ ok: true, resumedSessionId: oldId })
    expect(controller.getSnapshot().switching).toBe(false)
    expect((controller as unknown as { childTerminated: boolean }).childTerminated).toBe(false)
    expect(newFake.calls.find(call => call[0] === 'session/resume'))
      .toEqual(['session/resume', { sessionId: oldId }])

    // A failing session/resume on the new connection also recovers cleanly and closes it.
    const oldFake2 = fakeConnection({}, { methods: ['session/cancel'] })
    spyClose(oldFake2.connection)
    const badNew = fakeConnection({
      'session/resume': () => { throw new Error('resume exploded') },
    }, { methods: ['session/cancel', 'session/resume'] })
    const badClose = spyClose(badNew.connection)
    const controller2 = new SessionController(oldFake2.connection, {
      reconnectFactory: async () => badNew.connection,
    })
    const id2 = controller2.getSnapshot().sessionId
    oldFake2.notify('session.event', {
      sessionId: id2,
      event: { type: 'session/title', data: { title: 'x' } },
    })
    const failedResume = await controller2.reconnect()
    expect(failedResume.ok).toBe(false)
    expect(failedResume.error).toContain('resume exploded')
    expect(badClose).toHaveBeenCalledTimes(1)
    expect(controller2.getSnapshot().switching).toBe(false)
    expect((controller2 as unknown as { childTerminated: boolean }).childTerminated).toBe(true)
    expect(controller2.getSnapshot().programOutcome).toMatchObject({
      state: 'error', msg: expect.stringContaining('resume exploded'),
    })
    // The failed replacement's late notifications cannot reach the controller either.
    const itemCount = controller2.getSnapshot().items.length
    badNew.notify('dsh-tui/capabilities-changed', { methods: ['evil'] })
    badNew.exit({ code: 1, signal: null })
    expect(controller2.getSnapshot().items.length).toBe(itemCount)
    expect(controller2.getSnapshot().bridgeMethods).toEqual(['session/cancel'])
  })
})
