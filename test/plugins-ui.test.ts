import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough, Writable } from 'node:stream'
import React from 'react'
import { render } from 'ink'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { App } from '../src/ui/App.js'
import { SessionController } from '../src/ui/controller.js'
import { COMMAND_GROUPS, menuMatches, resolveCommand, shownCommands } from '../src/core/commands.js'
import {
  effectiveRows, pickerLineBudget, pickerLines, pickerShown, PREVIEW_MAX_ROWS,
  type Picker, type PickerView,
} from '../src/ui/chrome.js'
import { PALETTES } from '../src/ui/theme.js'
import {
  PLUGIN_PICKER_VALUES, PLUGIN_RECONNECT_NEW_NOTICE, PLUGIN_RECONNECT_RESUMED_NOTICE,
  PLUGIN_RESTART_REMINDER, PLUGIN_SORT_MODES, PLUGIN_SYMBOL_LEGEND,
  filterPluginPickerRows, isBundleAvailable, isOfficialBundle, isOfficialPlugin, nextPluginSortMode,
  parsePluginPickerValue, pluginBundleStatusBadge, pluginSortLabel,
  pluginBusyHint, pluginDisableConfirm, pluginDisplayId, pluginEnabledHint, pluginFailureHint,
  pluginLockedHint, pluginMutationHint, pluginNotInstalledHint, pluginOverriddenHint,
  pluginPickerRowMatches, pluginPickerRows, pluginPickerValueForBundle, pluginPickerValueForPlugin,
  pluginReadOnlyHint, pluginReconnectNotice, pluginRestartHint, pluginSourceBadge, pluginStatusBadge,
  pluginsPickerSubtitle, sanitizePluginText,
} from '../src/core/plugins-ui.js'
import type { PluginBundleRow, PluginRow, PluginsListResult } from '../src/bridge/plugins.js'
import { makeFakeConnection } from './support/fixtures.js'

function plugin(overrides: Partial<PluginRow> = {}): PluginRow {
  return {
    id: 'include:tool-todo',
    patchId: 'tool-todo',
    name: '@deepseek-ai/dsh-tool-todo',
    title: 'Tool Todo',
    description: 'Model-facing tool list',
    enabled: true,
    phase: 'active',
    tier: 'optional',
    source: '@deepseek-ai/dsh-base',
    ...overrides,
  }
}

function bundle(overrides: Partial<PluginBundleRow> = {}): PluginBundleRow {
  return {
    name: '@deepseek-ai/dsh-base',
    title: 'Base',
    description: 'Shared base composition',
    version: '0.4.0-rc.1',
    enabled: true,
    installed: true,
    official: true,
    availability: 'installation',
    tier: 'locked',
    readOnlyReason: 'tui-required',
    rowIds: ['tool-todo'],
    overrides: [],
    ...overrides,
  }
}

function sampleList(overrides: Partial<PluginsListResult> = {}): PluginsListResult {
  return {
    writable: true,
    hmrActive: true,
    profileName: 'dsh-tui',
    bundles: [
      bundle(),
      bundle({
        name: '@deepseek-ai/dsh-missing-bundle',
        title: 'Missing bundle',
        description: 'An optional bundle not installed yet',
        enabled: false,
        installed: false,
        official: true,
        availability: 'missing',
        tier: 'optional',
        readOnlyReason: undefined,
        version: '1.2.3',
        rowIds: [],
      }),
      bundle({
        name: '@deepseek-ai/dsh-exp-bundle',
        title: 'Experimental bundle',
        description: 'Installed optional bundle',
        enabled: false,
        installed: true,
        official: true,
        availability: 'installation',
        tier: 'optional',
        readOnlyReason: undefined,
        rowIds: [],
      }),
    ],
    plugins: [
      plugin(),
      plugin({
        id: 'include:agent-default-model',
        patchId: 'agent-default-model',
        name: '@deepseek-ai/dsh-agent-default-model',
        title: 'Agent default model',
        description: 'Selects the active model route',
        tier: 'confirm',
        confirmReason: 'changing the active model route may affect the current session',
        source: 'profile',
      }),
      plugin({
        id: 'include:pending-tool',
        patchId: 'pending-tool',
        name: 'pending-tool',
        title: 'Pending tool',
        enabled: false,
        phase: 'pending',
        source: 'profile',
      }),
      plugin({
        id: 'include:failed-tool',
        patchId: 'failed-tool',
        name: 'failed-tool',
        title: 'Failed tool',
        enabled: true,
        phase: 'failed',
        error: 'boom',
        source: 'profile',
      }),
      plugin({
        id: 'include:agent-loop',
        patchId: 'agent-loop',
        name: '@deepseek-ai/dsh-agent-loop',
        title: 'Agent loop',
        description: 'Core loop',
        tier: 'locked',
        readOnlyReason: 'tui-required',
        source: '@deepseek-ai/dsh-base',
      }),
      plugin({
        id: 'include:read-only-core',
        name: 'read-only-core',
        title: 'Read only core',
        tier: 'locked',
        readOnlyReason: 'management-required',
        source: 'profile',
      }),
    ],
    ...overrides,
  }
}

function sortFixture(): PluginsListResult {
  return sampleList({
    bundles: [
      bundle({
        name: '@alex/dsh-zeta', title: 'Zeta bundle', description: 'Third-party enabled bundle',
        official: false, enabled: true, installed: true, availability: 'profile',
        tier: 'optional', readOnlyReason: undefined, rowIds: [],
      }),
      bundle({
        name: '@deepseek-ai/dsh-base', title: 'Base', description: 'Stock enabled bundle',
      }),
      bundle({
        name: '@alex/dsh-alpha', title: 'Alpha bundle', description: 'Third-party disabled bundle',
        official: false, enabled: false, installed: true, availability: 'profile',
        tier: 'optional', readOnlyReason: undefined, rowIds: [],
      }),
      bundle({
        name: '@deepseek-ai/dsh-off', title: 'Off bundle', description: 'Stock disabled bundle',
        official: true, enabled: false, installed: true, availability: 'installation',
        tier: 'optional', readOnlyReason: undefined, rowIds: [],
      }),
      bundle({
        name: '@deepseek-ai/dsh-broken', title: 'Broken bundle', description: 'Stock failed bundle',
        official: true, enabled: false, installed: true, availability: 'installation',
        tier: 'optional', readOnlyReason: undefined, rowIds: [], error: 'boom',
      }),
      bundle({
        name: '@deepseek-ai/dsh-new', title: 'New bundle', description: 'Stock missing bundle',
        official: true, enabled: false, installed: false, availability: 'missing',
        tier: 'optional', readOnlyReason: undefined, rowIds: [],
      }),
    ],
    plugins: [
      plugin({
        id: 'include:z-custom-on', patchId: 'z-custom-on', name: '@alex/dsh-z-custom-on',
        title: 'Z custom on', description: 'Third-party active plugin',
        enabled: true, phase: 'active', tier: 'optional', source: '@alex/dsh-zeta',
      }),
      plugin({
        id: 'include:a-custom-off', patchId: 'a-custom-off', name: 'a-custom-off',
        title: 'A custom off', description: 'Third-party disabled plugin',
        enabled: false, phase: 'disabled', tier: 'optional', source: 'profile',
      }),
      plugin({
        id: 'include:m-custom-load', patchId: 'm-custom-load', name: 'm-custom-load',
        title: 'M custom loading', description: 'Third-party pending plugin',
        enabled: false, phase: 'pending', tier: 'optional', source: 'profile',
      }),
      plugin({
        id: 'include:b-custom-confirm', patchId: 'b-custom-confirm', name: '@alex/dsh-b-confirm',
        title: 'B custom confirm', description: 'Third-party confirm plugin',
        enabled: true, phase: 'active', tier: 'confirm', confirmReason: 'model route',
        source: 'profile',
      }),
      plugin({
        id: 'include:c-official-on', patchId: 'c-official-on', name: '@deepseek-ai/dsh-c-on',
        title: 'C official on', description: 'Stock active plugin',
        enabled: true, phase: 'active', tier: 'optional', source: '@deepseek-ai/dsh-base',
      }),
      plugin({
        id: 'include:d-official-off', patchId: 'd-official-off', name: '@deepseek-ai/dsh-d-off',
        title: 'D official off', description: 'Stock disabled plugin',
        enabled: false, phase: 'disabled', tier: 'optional', source: '@deepseek-ai/dsh-base',
      }),
      plugin({
        id: 'include:e-official-fail', patchId: 'e-official-fail', name: '@deepseek-ai/dsh-e-fail',
        title: 'E official fail', description: 'Stock failed plugin',
        enabled: true, phase: 'failed', tier: 'optional', error: 'bad',
        source: '@deepseek-ai/dsh-base',
      }),
      plugin({
        id: 'include:core-custom', patchId: 'core-custom', name: 'core-custom',
        title: 'Core custom', description: 'Third-party locked core',
        tier: 'locked', readOnlyReason: 'tui-required', enabled: false, phase: 'disabled',
        source: 'profile',
      }),
      plugin({
        id: 'include:core-official-a', patchId: 'core-official-a', name: '@deepseek-ai/dsh-core-a',
        title: 'Core official', description: 'Stock locked core',
        tier: 'locked', readOnlyReason: 'tui-required', enabled: true, phase: 'active',
        source: '@deepseek-ai/dsh-base',
      }),
    ],
  })
}

function pagedPluginList(): PluginsListResult {
  return sampleList({
    bundles: [],
    plugins: Array.from({ length: 24 }, (_, index) => {
      const id = String(index).padStart(2, '0')
      return plugin({
        id: `include:item-${id}`,
        patchId: `item-${id}`,
        name: `item-${id}`,
        title: `Item ${id}`,
        description: `Row ${id}`,
        enabled: true,
        phase: 'active',
        tier: 'optional',
        source: 'profile',
      })
    }),
  })
}

/** The page step the mounted picker paints for this list/filter at terminal size. */
function paintedPluginPageStep(
  list: PluginsListResult,
  rows: number,
  columns: number,
  filter: string,
): number {
  const picker: Picker = {
    action: 'plugins',
    title: 'Plugins',
    subtitle: pluginsPickerSubtitle(list, { restartPending: false, sort: 'status' }),
    rows: pluginPickerRows(list, { restartPending: false, sort: 'status' }),
    index: 0,
    filter,
    filterable: true,
  }
  const view: PickerView = {
    maxLines: pickerLineBudget(picker, columns, rows),
    reserveLines: 3,
    inspect: false,
    inspectScroll: 0,
  }
  const budget = Math.max(2, Math.min(12, rows - 8))
  const painted = pickerLines(picker, PALETTES.dark, columns, budget, PREVIEW_MAX_ROWS, view)
  return new Set(painted.lineRows.filter(index => index >= 0)).size
}

describe('plugins-ui row formatting and grouping', () => {
  it('orders rows: restart banner -> bundles -> optional plugins -> core toggle -> expanded core rows', () => {
    const list = sampleList()
    const collapsed = pluginPickerRows(list)
    const values = collapsed.map(row => row.value)
    expect(values).not.toContain(PLUGIN_PICKER_VALUES.restart)
    const firstBundle = values.findIndex(value => value.startsWith('bundle:'))
    const firstOptional = values.findIndex(value => value.startsWith('plugin:'))
    const coreToggle = values.indexOf(PLUGIN_PICKER_VALUES.coreToggle)
    expect(firstBundle).toBe(0)
    expect(firstOptional).toBeGreaterThan(firstBundle)
    expect(coreToggle).toBeGreaterThan(firstOptional)
    // Collapsed by default: no Tier 0 plugin rows are emitted.
    expect(collapsed.some(row => row.value === pluginPickerValueForPlugin('include:agent-loop'))).toBe(false)
    const toggle = collapsed[coreToggle]
    expect(toggle?.label).toBe('▸ Show Core (locked) plugins (2)')
    expect(toggle?.detail).toContain('collapsed by default')

    const expanded = pluginPickerRows(list, { showCore: true, restartPending: true })
    expect(expanded[0]).toMatchObject({
      label: '↻ Restart & resume session',
      value: PLUGIN_PICKER_VALUES.restart,
    })
    expect(expanded[0]?.detail).toContain('saved changes await restart')
    const expandedToggle = expanded.find(row => row.value === PLUGIN_PICKER_VALUES.coreToggle)
    expect(expandedToggle?.label).toBe('▾ Hide Core (locked) plugins (2)')
    const toggleIndex = expanded.findIndex(row => row.value === PLUGIN_PICKER_VALUES.coreToggle)
    const coreRows = expanded.filter(row =>
      row.value === pluginPickerValueForPlugin('include:agent-loop')
      || row.value === pluginPickerValueForPlugin('include:read-only-core'))
    expect(coreRows).toHaveLength(2)
    expect(expanded.indexOf(coreRows[0] as typeof expanded[number])).toBeGreaterThan(toggleIndex)
    const optionalIndex = expanded.findIndex(row => row.value === pluginPickerValueForPlugin('include:tool-todo'))
    expect(optionalIndex).toBeGreaterThan(0)
    expect(optionalIndex).toBeLessThan(toggleIndex)
  })

  it('paints status, tier, locked and source badges with concise sanitized details', () => {
    const list = sampleList({
      bundles: [
        bundle({
          title: '\u001b[31mBase\u001b[0m\u202e',
          description: `Shared ${'x'.repeat(400)}`,
        }),
        bundle({
          name: '@deepseek-ai/dsh-missing-bundle',
          enabled: false,
          installed: false,
          official: true,
          availability: 'missing',
          tier: 'optional',
          readOnlyReason: undefined,
          description: 'An optional bundle not installed yet',
          version: '1.2.3',
        }),
        bundle({
          name: '@deepseek-ai/dsh-exp-bundle',
          enabled: false,
          installed: true,
          official: true,
          availability: 'installation',
          tier: 'optional',
          readOnlyReason: undefined,
          description: 'Installed optional bundle',
        }),
        bundle({
          name: '@deepseek-ai/dsh-broken',
          enabled: false,
          installed: true,
          tier: 'optional',
          readOnlyReason: undefined,
          error: '\u001b[31mbroken\u0007',
          description: undefined,
          version: undefined,
        }),
        bundle({
          name: '@deepseek-ai/dsh-off',
          enabled: false,
          installed: true,
          tier: 'optional',
          readOnlyReason: undefined,
          description: undefined,
          version: undefined,
        }),
      ],
      plugins: [
        plugin(),
        plugin({
          id: 'include:disabled-tool', patchId: 'disabled-tool', name: 'disabled-tool',
          enabled: false, phase: 'disabled', source: 'profile',
        }),
        plugin({
          id: 'include:loading-tool', patchId: 'loading-tool', name: 'loading-tool',
          enabled: true, phase: 'loading', source: 'overlay',
        }),
        plugin({
          id: 'include:failed-tool', patchId: 'failed-tool', name: 'failed-tool',
          phase: 'failed', error: '\u001b[31mexploded\u0000', source: 'profile',
        }),
        plugin({
          id: 'include:agent-default-model', patchId: 'agent-default-model',
          name: '@deepseek-ai/dsh-agent-default-model', tier: 'confirm',
          confirmReason: 'changes model route', source: 'profile',
        }),
      ],
    })
    const rows = pluginPickerRows(list)
    const byValue = new Map(rows.map(row => [row.value, row]))
    const base = byValue.get(pluginPickerValueForBundle('@deepseek-ai/dsh-base'))
    expect(base?.label).toContain('[●]')
    expect(base?.label).toContain('[locked]')
    expect(base?.detail).toContain('v0.4.0-rc.1')
    expect(base?.detail?.length).toBeLessThanOrEqual(280)
    const broken = byValue.get(pluginPickerValueForBundle('@deepseek-ai/dsh-broken'))
    expect(broken?.label.startsWith('[!]')).toBe(true)
    expect(broken?.detail).toContain('error: broken')
    const off = byValue.get(pluginPickerValueForBundle('@deepseek-ai/dsh-off'))
    expect(off?.label.startsWith('[○]')).toBe(true)
    const missing = byValue.get(pluginPickerValueForBundle('@deepseek-ai/dsh-missing-bundle'))
    expect(missing?.label.startsWith('[↗]')).toBe(true)
    expect(missing?.detail).toContain('not installed')
    const exp = byValue.get(pluginPickerValueForBundle('@deepseek-ai/dsh-exp-bundle'))
    expect(exp?.label.startsWith('[○]')).toBe(true)

    const active = byValue.get(pluginPickerValueForPlugin('include:tool-todo'))
    expect(active?.label).toContain('[●]')
    expect(active?.label).toContain('[bundle]')
    expect(active?.detail).toContain('@deepseek-ai/dsh-base')
    expect(active?.detail).toContain('Model-facing tool list')
    expect(byValue.get(pluginPickerValueForPlugin('include:disabled-tool'))?.label).toContain('[○]')
    expect(byValue.get(pluginPickerValueForPlugin('include:disabled-tool'))?.label).toContain('[profile]')
    expect(byValue.get(pluginPickerValueForPlugin('include:loading-tool'))?.label).toContain('[~]')
    expect(byValue.get(pluginPickerValueForPlugin('include:loading-tool'))?.label).toContain('[profile]')
    const failed = byValue.get(pluginPickerValueForPlugin('include:failed-tool'))
    expect(failed?.label).toContain('[!]')
    expect(failed?.detail).toContain('error: exploded')
    const confirm = byValue.get(pluginPickerValueForPlugin('include:agent-default-model'))
    expect(confirm?.label).toContain('[⚠]')
    expect(confirm?.label).toContain('[profile]')

    const allText = JSON.stringify(rows)
    expect(allText).not.toContain('\u001b')
    expect(allText).not.toContain('\u202e')
    expect(allText).not.toContain('\u0007')
    expect(allText).not.toContain('\u0000')
    expect(pluginStatusBadge({ enabled: true, phase: 'active', error: undefined })).toBe('[●]')
    expect(pluginStatusBadge({ enabled: false, phase: 'disabled', error: undefined })).toBe('[○]')
    expect(pluginStatusBadge({ enabled: true, phase: 'loading', error: undefined })).toBe('[~]')
    expect(pluginStatusBadge({ enabled: true, phase: 'failed', error: 'x' })).toBe('[!]')
    expect(pluginBundleStatusBadge({ enabled: true, installed: true, error: undefined })).toBe('[●]')
    expect(pluginBundleStatusBadge({ enabled: false, installed: true, error: undefined })).toBe('[○]')
    expect(pluginBundleStatusBadge({ enabled: false, installed: false, error: undefined })).toBe('[↗]')
    expect(pluginBundleStatusBadge({
      enabled: false, installed: false, availability: 'installation', error: undefined,
    })).toBe('[○]')
    expect(pluginBundleStatusBadge({
      enabled: true, installed: false, availability: 'installation', error: undefined,
    })).toBe('[●]')
    expect(pluginBundleStatusBadge({
      enabled: false, installed: false, availability: 'on-demand', error: undefined,
    })).toBe('[↗]')
    expect(isBundleAvailable({ installed: true, availability: 'profile' })).toBe(true)
    expect(isBundleAvailable({ installed: false, availability: 'installation' })).toBe(true)
    expect(isBundleAvailable({ installed: false, availability: 'on-demand' })).toBe(false)
    expect(isBundleAvailable({ installed: false, availability: 'missing' })).toBe(false)
    expect(pluginBundleStatusBadge({ enabled: true, installed: true, error: 'x' })).toBe('[!]')
    expect(pluginSourceBadge('profile')).toBe('[profile]')
    expect(pluginSourceBadge('overlay')).toBe('[profile]')
    expect(pluginSourceBadge('@deepseek-ai/dsh-base')).toBe('[bundle]')
    expect(pluginSourceBadge(undefined)).toBeUndefined()
  })

  it('treats installation-shipped optional bundles as available rows without "not installed" noise', () => {
    const list = sampleList({
      bundles: [
        bundle({
          name: '@deepseek-ai/dsh-shipped',
          installed: false,
          availability: 'installation',
          enabled: false,
          tier: 'optional',
          readOnlyReason: undefined,
          rowIds: [],
        }),
        bundle({
          name: '@deepseek-ai/dsh-on-demand',
          installed: false,
          availability: 'on-demand',
          enabled: false,
          tier: 'optional',
          readOnlyReason: undefined,
          rowIds: [],
        }),
      ],
    })
    const rows = pluginPickerRows(list)
    const shipped = rows.find(row => row.value === pluginPickerValueForBundle('@deepseek-ai/dsh-shipped'))
    expect(shipped?.label.startsWith('[○]')).toBe(true)
    expect(shipped?.detail ?? '').not.toContain('not installed')
    expect(shipped?.keywords ?? '').toContain('installed')
    expect(shipped?.keywords ?? '').toContain('shipped')
    const onDemand = rows.find(row => row.value === pluginPickerValueForBundle('@deepseek-ai/dsh-on-demand'))
    expect(onDemand?.label.startsWith('[↗]')).toBe(true)
    expect(onDemand?.detail ?? '').toContain('not installed')
    // The shipped disabled bundle sorts with installed-disabled bundles, ahead of
    // uninstalled/on-demand bundles whose badge is [↗].
    const statusOrder = rows.map(row => row.value)
    expect(statusOrder.indexOf(pluginPickerValueForBundle('@deepseek-ai/dsh-shipped')))
      .toBeLessThan(statusOrder.indexOf(pluginPickerValueForBundle('@deepseek-ai/dsh-on-demand')))
    expect(filterPluginPickerRows(rows, 'installed').map(row => row.value))
      .toContain(pluginPickerValueForBundle('@deepseek-ai/dsh-shipped'))
    expect(filterPluginPickerRows(rows, 'installed').map(row => row.value))
      .not.toContain(pluginPickerValueForBundle('@deepseek-ai/dsh-on-demand'))
  })

  it('filters cleanly across id, patchId, title, module, bundle, description, source, phase and error', () => {
    const list = sampleList()
    const rows = pluginPickerRows(list, { showCore: true })
    const search = (query: string): string[] => filterPluginPickerRows(rows, query).map(row => row.value)
    expect(search('include:agent-default-model')).toContain(pluginPickerValueForPlugin('include:agent-default-model'))
    expect(search('tool-todo')).toContain(pluginPickerValueForPlugin('include:tool-todo'))
    expect(search('Tool Todo')).toContain(pluginPickerValueForPlugin('include:tool-todo'))
    expect(search('@deepseek-ai/dsh-tool-todo')).toContain(pluginPickerValueForPlugin('include:tool-todo'))
    expect(search('dsh-missing-bundle')).toContain(pluginPickerValueForBundle('@deepseek-ai/dsh-missing-bundle'))
    expect(search('Model-facing')).toContain(pluginPickerValueForPlugin('include:tool-todo'))
    expect(search('management-required')).toContain(pluginPickerValueForPlugin('include:read-only-core'))
    expect(search('pending')).toContain(pluginPickerValueForPlugin('include:pending-tool'))
    expect(search('selected-plugin-does-not-exist')).toEqual([])
    expect(pluginPickerRowMatches(rows[0]!, 'base')).toBe(true)
    // The picker's own filter resolves through PickerRow.keywords as well.
    const picker = {
      action: 'plugins' as const, title: 'Plugins', rows, index: 0, filter: 'failed-tool', filterable: true,
    }
    const shown = pickerShown(picker).map(index => effectiveRows(picker)[index]?.value)
    expect(shown).toContain(pluginPickerValueForPlugin('include:failed-tool'))
    // The status hint row counts in pickerFixedRows/pickerLines without breaking the width.
    const lines = pickerLines({ ...picker, filter: '', hint: 'Disabled tool-todo (live)', hintTone: 'accent' }, PALETTES.dark, 100)
    const rendered = lines.lines.map(line => line.spans.map(span => span.text).join(''))
    expect(rendered.some(line => line.includes('Disabled tool-todo (live)'))).toBe(true)
  })

  it('builds subtitles, hints, notices and the safe Cancel-default disable confirmation', () => {
    const list = sampleList()
    expect(pluginsPickerSubtitle(list)).toBe(
      `dsh-tui · 6 plugins · 3 bundles · live HMR · sort: Status\n${PLUGIN_SYMBOL_LEGEND}`,
    )
    expect(pluginsPickerSubtitle({ ...list, hmrActive: false }))
      .toBe(`dsh-tui · 6 plugins · 3 bundles · restart required · sort: Status\n${PLUGIN_SYMBOL_LEGEND}`)
    expect(pluginsPickerSubtitle({ ...list, writable: false, hmrActive: false }))
      .toBe(`dsh-tui · 6 plugins · 3 bundles · read-only · sort: Status\n${PLUGIN_SYMBOL_LEGEND}`)
    expect(pluginsPickerSubtitle(list, { restartPending: true })).toContain('saved changes await restart')
    expect(pluginsPickerSubtitle({ ...list, truncated: { plugins: true } })).toContain('truncated')

    expect(pluginEnabledHint('tool-todo', true)).toBe('Enabled tool-todo (live)')
    expect(pluginEnabledHint('tool-todo', false)).toBe('Disabled tool-todo (live)')
    expect(pluginRestartHint('tool-todo')).toBe('Saved tool-todo — select "Restart & resume session" to apply')
    expect(pluginOverriddenHint('tool-todo')).toContain('~/.dsh/cordis.patch.yml')
    expect(pluginOverriddenHint('tool-todo')).toContain('config.toml')
    expect(pluginNotInstalledHint('@deepseek-ai/dsh-x'))
      .toBe('Not installed — run: dsh plugin add @deepseek-ai/dsh-x')
    expect(pluginLockedHint('dsh-tui-bridge', 'tui-required')).toContain('locked')
    expect(pluginLockedHint('dsh-tui-bridge', 'tui-required')).toContain('cannot be toggled')
    expect(pluginReadOnlyHint()).toContain('Read-only list')
    expect(pluginBusyHint()).toContain('turn is running')
    expect(pluginFailureHint(new Error('\u001b[31mboom\u0007'))).toBe('boom')
    expect(pluginReconnectNotice('s1')).toBe(PLUGIN_RECONNECT_RESUMED_NOTICE)
    expect(pluginReconnectNotice()).toBe(PLUGIN_RECONNECT_NEW_NOTICE)
    expect(PLUGIN_RESTART_REMINDER).toContain('Restart & resume session')

    expect(pluginMutationHint({ id: 'x', enabled: true, application: 'applied' }))
      .toEqual({ text: 'Enabled x (live)', tone: 'accent' })
    expect(pluginMutationHint({ id: 'x', enabled: false, application: 'restart-required', restartReason: 'no-hmr' }))
      .toEqual({ text: 'Saved x — select "Restart & resume session" to apply', tone: 'warn' })
    expect(pluginMutationHint({ id: 'x', enabled: false, application: 'overridden' }).text)
      .toContain('Higher-priority patch overrides x')
    expect(pluginMutationHint({ id: 'x', enabled: false, application: 'failed', error: 'disk full' }))
      .toEqual({ text: 'Change failed: disk full', tone: 'err' })
    expect(pluginMutationHint({ id: 'x', enabled: false, application: 'cancelled' }).text).toBe('Change cancelled')

    const confirm = pluginDisableConfirm(plugin({
      tier: 'confirm',
      confirmReason: 'changing the active model route may affect the current session',
    }))
    expect(confirm.title).toBe('Disable plugin?')
    expect(confirm.subtitle).toContain('include:tool-todo')
    expect(confirm.subtitle).toContain('tool-todo')
    expect(confirm.subtitle).toContain('changing the active model route')
    expect(confirm.rows.map(row => row.label)).toEqual(['Cancel', 'Disable'])
    expect(confirm.rows.map(row => row.value)).toEqual(['cancel', 'disable'])
    expect(confirm.target).toEqual({
      entryId: 'include:tool-todo',
      displayId: 'tool-todo',
      confirmReason: 'changing the active model route may affect the current session',
    })

    expect(parsePluginPickerValue('restart')).toEqual({ kind: 'restart' })
    expect(parsePluginPickerValue('core-toggle')).toEqual({ kind: 'core-toggle' })
    expect(parsePluginPickerValue('plugin:include:x')).toEqual({ kind: 'plugin', id: 'include:x' })
    expect(parsePluginPickerValue('bundle:@scope/pkg')).toEqual({ kind: 'bundle', name: '@scope/pkg' })
    expect(parsePluginPickerValue('section:bundles')).toEqual({ kind: 'section', section: 'bundles' })
    expect(parsePluginPickerValue('other')).toEqual({ kind: 'unknown' })
    expect(sanitizePluginText('\u001b[31mred\u001b[0m \u202e ok\u0007', 100)).toBe('red ok')
    expect(sanitizePluginText('abcdefghij', 5)).toBe('abcd…')
    expect(pluginDisplayId(plugin())).toBe('tool-todo')
  })

  it('exports ordered sort modes, cycling helpers and the complete symbol legend', () => {
    expect(PLUGIN_SORT_MODES).toEqual(['status', 'name', 'type', 'origin'])
    expect(PLUGIN_SORT_MODES.map(mode => pluginSortLabel(mode))).toEqual([
      'Status', 'Name', 'Type', 'Custom / Official',
    ])
    expect(PLUGIN_SYMBOL_LEGEND).toBe(
      '[●] enabled · [○] disabled · [~] loading · [!] failed · [↗] not installed · [⚠] confirm to disable',
    )
    expect(nextPluginSortMode('status')).toBe('name')
    expect(nextPluginSortMode('name')).toBe('type')
    expect(nextPluginSortMode('type')).toBe('origin')
    expect(nextPluginSortMode('origin')).toBe('status')
    expect(nextPluginSortMode('status', -1)).toBe('origin')
    expect(nextPluginSortMode('origin', -1)).toBe('type')
    expect(nextPluginSortMode('name', -1)).toBe('status')
  })

  it('formats a two-line subtitle with the active sort label and an unclipped legend', () => {
    const list = sortFixture()
    for (const mode of PLUGIN_SORT_MODES) {
      const subtitle = pluginsPickerSubtitle(list, { sort: mode })
      const lines = subtitle.split('\n')
      expect(lines).toHaveLength(2)
      expect(lines[0]).toBe(`dsh-tui · 9 plugins · 6 bundles · live HMR · sort: ${pluginSortLabel(mode)}`)
      expect(lines[1]).toBe(PLUGIN_SYMBOL_LEGEND)
      for (const symbol of ['[●]', '[○]', '[~]', '[!]', '[↗]', '[⚠]']) {
        expect(lines[1]).toContain(symbol)
      }
    }
    const restarting = pluginsPickerSubtitle(list, { sort: 'origin', restartPending: true })
    expect(restarting.split('\n')[0]).toBe(
      'dsh-tui · 9 plugins · 6 bundles · live HMR · sort: Custom / Official · saved changes await restart',
    )
    expect(restarting.split('\n')[1]).toBe(PLUGIN_SYMBOL_LEGEND)
    const truncated = pluginsPickerSubtitle({ ...list, truncated: { bundles: true } }, { sort: 'name' })
    expect(truncated.split('\n')[0]).toBe(
      'dsh-tui · 9 plugins · 6 bundles · live HMR · sort: Name · truncated',
    )
    const longProfile = pluginsPickerSubtitle({ ...list, profileName: 'p'.repeat(400) }, { sort: 'status' })
    expect(longProfile.split('\n')[0]?.length).toBeLessThanOrEqual(200)
    expect(longProfile.split('\n')[1]).toBe(PLUGIN_SYMBOL_LEGEND)
  })

  it('sorts all four modes deterministically while pinning restart at top and core at bottom', () => {
    const list = sortFixture()
    const P = pluginPickerValueForPlugin
    const B = pluginPickerValueForBundle
    const expected: Record<(typeof PLUGIN_SORT_MODES)[number], { main: string[]; core: string[] }> = {
      status: {
        main: [
          B('@alex/dsh-zeta'),
          B('@deepseek-ai/dsh-base'),
          P('include:b-custom-confirm'),
          P('include:c-official-on'),
          P('include:z-custom-on'),
          P('include:m-custom-load'),
          B('@deepseek-ai/dsh-broken'),
          P('include:e-official-fail'),
          B('@alex/dsh-alpha'),
          B('@deepseek-ai/dsh-off'),
          P('include:a-custom-off'),
          P('include:d-official-off'),
          B('@deepseek-ai/dsh-new'),
        ],
        core: [P('include:core-official-a'), P('include:core-custom')],
      },
      name: {
        main: [
          B('@alex/dsh-alpha'),
          B('@alex/dsh-zeta'),
          B('@deepseek-ai/dsh-base'),
          B('@deepseek-ai/dsh-broken'),
          B('@deepseek-ai/dsh-new'),
          B('@deepseek-ai/dsh-off'),
          P('include:a-custom-off'),
          P('include:b-custom-confirm'),
          P('include:c-official-on'),
          P('include:d-official-off'),
          P('include:e-official-fail'),
          P('include:m-custom-load'),
          P('include:z-custom-on'),
        ],
        core: [P('include:core-custom'), P('include:core-official-a')],
      },
      type: {
        main: [
          B('@alex/dsh-zeta'),
          B('@deepseek-ai/dsh-base'),
          B('@deepseek-ai/dsh-broken'),
          B('@alex/dsh-alpha'),
          B('@deepseek-ai/dsh-off'),
          B('@deepseek-ai/dsh-new'),
          P('include:a-custom-off'),
          P('include:c-official-on'),
          P('include:d-official-off'),
          P('include:e-official-fail'),
          P('include:m-custom-load'),
          P('include:z-custom-on'),
          P('include:b-custom-confirm'),
        ],
        core: [P('include:core-custom'), P('include:core-official-a')],
      },
      origin: {
        main: [
          B('@alex/dsh-zeta'),
          P('include:b-custom-confirm'),
          P('include:z-custom-on'),
          B('@alex/dsh-alpha'),
          P('include:a-custom-off'),
          P('include:m-custom-load'),
          B('@deepseek-ai/dsh-base'),
          P('include:c-official-on'),
          B('@deepseek-ai/dsh-broken'),
          B('@deepseek-ai/dsh-new'),
          B('@deepseek-ai/dsh-off'),
          P('include:d-official-off'),
          P('include:e-official-fail'),
        ],
        core: [P('include:core-custom'), P('include:core-official-a')],
      },
    }
    for (const mode of PLUGIN_SORT_MODES) {
      const rows = pluginPickerRows(list, { showCore: true, restartPending: true, sort: mode })
      const expectedValues = [
        PLUGIN_PICKER_VALUES.restart,
        ...expected[mode].main,
        PLUGIN_PICKER_VALUES.coreToggle,
        ...expected[mode].core,
      ]
      expect(rows.map(row => row.value), mode).toEqual(expectedValues)
      expect(rows[0]?.value).toBe(PLUGIN_PICKER_VALUES.restart)
      const toggleIndex = rows.findIndex(row => row.value === PLUGIN_PICKER_VALUES.coreToggle)
      expect(toggleIndex).toBe(rows.length - expected[mode].core.length - 1)
      expect(rows.slice(toggleIndex + 1).map(row => row.value)).toEqual(expected[mode].core)

      const collapsed = pluginPickerRows(list, { restartPending: true, sort: mode })
      expect(collapsed[0]?.value).toBe(PLUGIN_PICKER_VALUES.restart)
      expect(collapsed.at(-1)?.value).toBe(PLUGIN_PICKER_VALUES.coreToggle)
    }
  })

  it('classifies custom vs official rows and supports origin/kind/install filtering', () => {
    expect(isOfficialBundle(bundle({ official: true }))).toBe(true)
    expect(isOfficialBundle(bundle({ name: '@alex/dsh-emacs', official: false }))).toBe(false)
    const officialSet = new Set(['@deepseek-ai/dsh-base'])
    expect(isOfficialPlugin(plugin(), officialSet)).toBe(true)
    expect(isOfficialPlugin(plugin({ name: '@alex/dsh-custom', source: '@alex/dsh-zeta' }), officialSet)).toBe(false)
    expect(isOfficialPlugin(plugin({ name: 'plain-tool', source: '@deepseek-ai/dsh-base' }), officialSet)).toBe(true)
    expect(isOfficialPlugin(plugin({ name: 'plain-tool', source: 'profile' }), officialSet)).toBe(false)
    expect(isOfficialPlugin(
      plugin({ name: 'plain-tool', source: '@deepseek-ai/dsh-base' }),
      [bundle({ name: '@deepseek-ai/dsh-base', official: true })],
    )).toBe(true)
    expect(isOfficialPlugin(
      plugin({ name: 'plain-tool', source: '@alex/dsh-zeta' }),
      [bundle({ name: '@alex/dsh-zeta', official: false })],
    )).toBe(false)

    const list = sortFixture()
    const P = pluginPickerValueForPlugin
    const B = pluginPickerValueForBundle
    const rows = pluginPickerRows(list, { showCore: true })
    const byValue = new Map(rows.map(row => [row.value, row]))
    const customBundle = byValue.get(B('@alex/dsh-zeta'))
    expect(customBundle?.label).toContain('[●] [bundle] @alex/dsh-zeta')
    expect(customBundle?.label).toContain('[custom]')
    expect(customBundle?.detail).toContain('custom')
    expect(customBundle?.keywords).toContain('custom')
    expect(customBundle?.keywords).toContain('bundle')
    expect(customBundle?.keywords).toContain('installed')
    const officialBundle = byValue.get(B('@deepseek-ai/dsh-base'))
    expect(officialBundle?.label).toContain('[●] [bundle] @deepseek-ai/dsh-base [locked]')
    expect(officialBundle?.label).not.toContain('[custom]')
    expect(officialBundle?.detail).toContain('official')
    expect(officialBundle?.keywords).toContain('official')
    expect(officialBundle?.keywords).toContain('bundle')
    expect(officialBundle?.keywords).toContain('installed')
    const missingBundle = byValue.get(B('@deepseek-ai/dsh-new'))
    expect(missingBundle?.detail).toContain('not installed')
    expect(missingBundle?.keywords).toContain('not installed')
    expect(missingBundle?.keywords).toContain('bundle')
    expect(missingBundle?.keywords).toContain('official')

    const customPlugin = byValue.get(P('include:z-custom-on'))
    expect(customPlugin?.label).toContain('[custom]')
    expect(customPlugin?.detail).toContain('custom')
    expect(customPlugin?.keywords).toContain('plugin')
    expect(customPlugin?.keywords).toContain('custom')
    expect(customPlugin?.keywords).toContain('installed')
    const officialPlugin = byValue.get(P('include:c-official-on'))
    expect(officialPlugin?.label).not.toContain('[custom]')
    expect(officialPlugin?.detail).toContain('official')
    expect(officialPlugin?.keywords).toContain('plugin')
    expect(officialPlugin?.keywords).toContain('official')
    expect(officialPlugin?.keywords).toContain('bundle')

    const search = (query: string): string[] => filterPluginPickerRows(rows, query).map(row => row.value)
    expect(search('custom')).toEqual([
      B('@alex/dsh-zeta'),
      P('include:b-custom-confirm'),
      P('include:z-custom-on'),
      P('include:m-custom-load'),
      B('@alex/dsh-alpha'),
      P('include:a-custom-off'),
      P('include:core-custom'),
    ])
    expect(search('official')).toEqual([
      B('@deepseek-ai/dsh-base'),
      P('include:c-official-on'),
      B('@deepseek-ai/dsh-broken'),
      P('include:e-official-fail'),
      B('@deepseek-ai/dsh-off'),
      P('include:d-official-off'),
      B('@deepseek-ai/dsh-new'),
      P('include:core-official-a'),
    ])
    expect(search('not installed')).toEqual([B('@deepseek-ai/dsh-new')])
    expect(search('installed')).toContain(B('@deepseek-ai/dsh-base'))
    expect(search('installed')).toContain(P('include:z-custom-on'))
    expect(search('installed')).not.toContain(B('@deepseek-ai/dsh-new'))
    expect(search('bundle')).toEqual(expect.arrayContaining([
      B('@alex/dsh-zeta'),
      B('@deepseek-ai/dsh-base'),
      B('@deepseek-ai/dsh-new'),
    ]))
    expect(search('plugin')).toEqual(expect.arrayContaining([
      P('include:z-custom-on'),
      P('include:c-official-on'),
      P('include:core-custom'),
    ]))
    expect(search('plugin')).not.toContain(B('@deepseek-ai/dsh-base'))
  })

  it('registers /plugins under Setup gated on plugins/list (profile-agnostic)', () => {
    const setup = COMMAND_GROUPS.find(group => group.group === 'Setup')
    expect(setup?.commands.map(command => command.name)).toContain('/plugins')
    expect(resolveCommand('/plugins')).toMatchObject({
      name: '/plugins', group: 'Setup', kind: 'local', requires: 'plugins/list',
    })
    expect(shownCommands(undefined, undefined, ['session/cancel']).map(command => command.name))
      .not.toContain('/plugins')
    expect(shownCommands(undefined, undefined, ['plugins/list']).map(command => command.name))
      .toContain('/plugins')
    expect(shownCommands().map(command => command.name)).toContain('/plugins')
    expect(menuMatches('/plu', undefined, undefined, ['plugins/list']).map(command => command.name))
      .toContain('/plugins')
  })
})

/** Non-TTY stdout for mounted-App tests. */
class Capture extends Writable {
  isTTY = false
  columns = 110
  rows = 32
  private readonly chunks: string[] = []
  override _write(chunk: unknown, _encoding: BufferEncoding, callback: (error?: Error | null) => void): void {
    this.chunks.push(String(chunk))
    callback()
  }
  text(): string { return this.chunks.join('') }
  frames(): string[] { return this.chunks }
}

function latestFrame(stdout: Capture): string {
  return [...stdout.frames()].reverse().find(chunk => chunk.trim().length > 0) ?? ''
}

function frameWith(stdout: Capture, needle: string): string {
  return [...stdout.frames()].reverse().find(chunk => chunk.includes(needle)) ?? ''
}

/** The current picker's banded row line (selection marker `❯`), ANSI-stripped. */
function selectedPickerLine(frame: string): string | undefined {
  const plain = frame.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '')
  return plain.split('\n').find(line => line.includes('❯ '))
}

function fakeStdin(): PassThrough {
  const stdin = new PassThrough() as PassThrough & {
    isTTY?: boolean; setRawMode?: (mode: boolean) => unknown; ref?: () => unknown; unref?: () => unknown
  }
  stdin.isTTY = true
  stdin.setRawMode = () => stdin
  stdin.ref = () => stdin
  stdin.unref = () => stdin
  return stdin
}

const tick = (): Promise<void> => new Promise(resolve => { setTimeout(resolve, 25) })

describe('mounted App /plugins interaction', () => {
  let home: string
  let previousStateHome: string | undefined
  let previousTheme: string | undefined

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'dsh-tui-plugins-ui-'))
    previousStateHome = process.env.XDG_STATE_HOME
    process.env.XDG_STATE_HOME = join(home, 'state')
    previousTheme = process.env.DSH_TUI_THEME
    process.env.DSH_TUI_THEME = 'dark'
  })

  afterEach(() => {
    if (previousStateHome === undefined) delete process.env.XDG_STATE_HOME
    else process.env.XDG_STATE_HOME = previousStateHome
    if (previousTheme === undefined) delete process.env.DSH_TUI_THEME
    else process.env.DSH_TUI_THEME = previousTheme
    rmSync(home, { recursive: true, force: true })
  })

  function mount(controller: SessionController, options: {
    fullscreen?: boolean
    rows?: number
    columns?: number
  } = {}): {
    app: ReturnType<typeof render>
    stdin: PassThrough
    stdout: Capture
  } {
    const stdin = fakeStdin()
    const stdout = new Capture()
    stdout.rows = options.rows ?? 32
    stdout.columns = options.columns ?? 110
    // Unthrottled frames (`debug`): Ink writes every picker transition immediately instead
    // of holding the live region until unmount, so steps can be asserted in sequence.
    const app = render(React.createElement(App, {
      controller, profileName: 'dsh-tui', fullscreen: options.fullscreen === true,
      persistPreferences: () => ({ ok: true }),
    }), {
      stdout: stdout as unknown as NodeJS.WritableStream,
      stdin: stdin as unknown as NodeJS.ReadableStream,
      stderr: new Capture() as unknown as NodeJS.WritableStream,
      exitOnCtrlC: false,
      interactive: false,
      patchConsole: false,
      debug: true,
    })
    return { app, stdin, stdout }
  }

  type MutationMode = 'applied' | 'restart-required' | 'overridden' | 'throw'

  function makeBackend(options: {
    initial?: PluginsListResult
    modes?: Array<MutationMode>
  } = {}) {
    const list = options.initial ?? sampleList()
    const modes = options.modes ?? []
    let mutationIndex = 0
    const calls = {
      plugin: [] as unknown[],
      bundle: [] as unknown[],
      list: 0,
    }
    const capabilities = {
      version: 1,
      methods: ['session/cancel', 'plugins/list', 'plugins/set-enabled', 'plugins/set-bundle-enabled'],
      notifications: [],
    }
    const fake = makeFakeConnection({
      'plugins/list': () => {
        calls.list += 1
        return list
      },
      'plugins/set-enabled': (params: any) => {
        calls.plugin.push(params)
        const mode = modes[mutationIndex++] ?? 'applied'
        if (mode === 'throw') throw new Error('bridge exploded')
        if (mode === 'applied') {
          const target = list.plugins?.find(row => row.id === params.entryId)
          if (target !== undefined) {
            target.enabled = params.enabled
            target.phase = params.enabled ? 'active' : 'disabled'
          }
        }
        return {
          ok: true,
          changed: mode === 'applied',
          application: mode,
          ...(mode === 'restart-required' ? { restartReason: 'no-hmr' } : {}),
          capabilities,
        }
      },
      'plugins/set-bundle-enabled': (params: any) => {
        calls.bundle.push(params)
        const mode = modes[mutationIndex++] ?? 'applied'
        if (mode === 'throw') throw new Error('bundle exploded')
        if (mode === 'applied') {
          const target = list.bundles?.find(row => row.name === params.name)
          if (target !== undefined) target.enabled = params.enabled
        }
        return {
          ok: true,
          changed: mode === 'applied',
          application: mode,
          ...(mode === 'restart-required' ? { restartReason: 'no-hmr' } : {}),
          capabilities,
        }
      },
    }, { methods: capabilities.methods })
    return { fake, list, calls, capabilities }
  }

  async function runCommand(stdin: PassThrough, command: string): Promise<void> {
    stdin.write(command)
    await tick()
    stdin.write('\r')
    await tick()
    await tick()
  }

  async function typeFilter(stdin: PassThrough, text: string): Promise<void> {
    stdin.write(text)
    await tick()
  }

  it('opens the picker, filters with spaces without toggling, toggles on Enter and shows the live hint', async () => {
    const backend = makeBackend()
    const controller = new SessionController(backend.fake.connection)
    const { app, stdin, stdout } = mount(controller)
    try {
      await tick()
      await runCommand(stdin, '/plugins')
      let frame = frameWith(stdout, 'Plugins')
      expect(frame).toContain('Plugins')
      expect(frame).toContain('[●] [bundle] @deepseek-ai/dsh-base [locked]')
      expect(frame).toContain('[↗] [bundle] @deepseek-ai/dsh-missing-bundle')
      expect(frame).toContain('[●] [bundle] tool-todo')
      expect(frame).toContain('[●] [⚠] [profile] agent-default-model')
      expect(frame).toContain('▸ Show Core (locked) plugins (2)')
      expect(frame).not.toContain('agent-loop')

      await typeFilter(stdin, 'tool todo')
      frame = frameWith(stdout, 'Plugins')
      expect(latestFrame(stdout)).toContain('filter: tool todo')
      expect(backend.calls.plugin).toEqual([])
      expect(backend.calls.bundle).toEqual([])

      stdin.write('\r')
      await tick()
      await tick()
      expect(backend.calls.plugin).toEqual([{ entryId: 'include:tool-todo', enabled: false }])
      frame = frameWith(stdout, 'Plugins')
      expect(frame).toContain('Disabled tool-todo (live)')
      expect(frame).toContain('[○] [bundle] tool-todo')
      // The picker stayed open, kept the filter and selection, and kept the hint visible.
      expect(frame).toContain('Plugins')
      expect(frame).toContain('filter: tool todo')

      stdin.write('\x1b')
      await tick()
      expect(latestFrame(stdout)).not.toContain('Plugins')
    } finally {
      app.unmount()
      await tick()
    }
  })

  it('cycles sort modes with Tab and Shift+Tab while keeping filter, highlight, legend and hint in sync', async () => {
    const backend = makeBackend()
    const controller = new SessionController(backend.fake.connection)
    const { app, stdin, stdout } = mount(controller)
    try {
      await tick()
      await runCommand(stdin, '/plugins')
      let frame = frameWith(stdout, 'Plugins')
      expect(frame).toContain('dsh-tui · 6 plugins · 3 bundles · live HMR · sort: Status')
      expect(frame).toContain(PLUGIN_SYMBOL_LEGEND)
      expect(frame).toContain('↑↓ PgUp/Dn move · Enter toggle · Tab sort · Esc close · type to filter')
      expect(selectedPickerLine(frame)).toContain('@deepseek-ai/dsh-base')

      await typeFilter(stdin, 'tool')
      frame = frameWith(stdout, 'Plugins')
      expect(frame).toContain('filter: tool')
      expect(frame).not.toContain('[bundle] @deepseek-ai/dsh-base')
      expect(selectedPickerLine(frame)).toContain('tool-todo')

      const pressAndCheck = async (input: string, expectedSort: string): Promise<void> => {
        stdin.write(input)
        await tick()
        const current = frameWith(stdout, 'Plugins')
        expect(current).toContain(`sort: ${expectedSort}`)
        expect(current).toContain(`Sorted by ${expectedSort} (Tab to cycle)`)
        expect(current).toContain('Tab sort')
        expect(current).toContain('filter: tool')
        expect(current).not.toContain('[bundle] @deepseek-ai/dsh-base')
        expect(selectedPickerLine(current)).toContain('tool-todo')
        expect(current).toContain(PLUGIN_SYMBOL_LEGEND)
      }

      await pressAndCheck('\t', 'Name')
      await pressAndCheck('\t', 'Type')
      await pressAndCheck('\t', 'Custom / Official')
      await pressAndCheck('\t', 'Status')
      await pressAndCheck('\x1b[Z', 'Custom / Official')
      await pressAndCheck('\x1b[Z', 'Type')

      // Tab never toggles a row or fires a plugin mutation.
      expect(backend.calls.plugin).toEqual([])
      expect(backend.calls.bundle).toEqual([])

      // Reopening resets the sort mode to Status, clears the filter and sort hint.
      stdin.write('\x1b')
      await tick()
      await runCommand(stdin, '/plugins')
      frame = frameWith(stdout, 'Plugins')
      expect(frame).toContain('sort: Status')
      expect(frame).not.toContain('Sorted by ')
      expect(frame).toContain('type to filter')
      expect(selectedPickerLine(frame)).toContain('@deepseek-ai/dsh-base')
    } finally {
      app.unmount()
      await tick()
    }
  })

  async function runPluginPaging(fullscreen: boolean): Promise<void> {
    const list = pagedPluginList()
    const backend = makeBackend({ initial: list })
    const controller = new SessionController(backend.fake.connection)
    const { app, stdin, stdout } = mount(controller, { fullscreen, rows: 16, columns: 110 })
    try {
      await tick()
      await runCommand(stdin, '/plugins')
      await typeFilter(stdin, 'item-')
      let frame = frameWith(stdout, 'Plugins')
      expect(frame).toContain('↑↓ PgUp/Dn move · Enter toggle · Tab sort · Esc close · filter: item-')
      expect(selectedPickerLine(frame)).toContain('item-00')

      const pageStep = paintedPluginPageStep(list, 16, 110, 'item-')
      expect(pageStep).toBeGreaterThan(1)
      expect(pageStep).toBeLessThan(24)
      const itemId = (index: number): string => `item-${String(index).padStart(2, '0')}`
      const modeLabel = fullscreen ? 'fullscreen' : 'inline'

      let selected = 0
      while (selected < 23) {
        const expected = Math.min(23, selected + pageStep)
        stdin.write('\x1b[6~')
        await tick()
        frame = frameWith(stdout, 'Plugins')
        expect(
          selectedPickerLine(frame),
          `PgDn from ${selected} in ${modeLabel} should land on ${itemId(expected)}`,
        ).toContain(itemId(expected))
        selected = expected
      }
      // At the bottom, another PgDn clamps instead of wrapping to the top.
      stdin.write('\x1b[6~')
      await tick()
      frame = frameWith(stdout, 'Plugins')
      expect(selectedPickerLine(frame), `PgDn clamp at bottom in ${modeLabel}`).toContain(itemId(23))

      while (selected > 0) {
        const expected = Math.max(0, selected - pageStep)
        stdin.write('\x1b[5~')
        await tick()
        frame = frameWith(stdout, 'Plugins')
        expect(
          selectedPickerLine(frame),
          `PgUp from ${selected} in ${modeLabel} should land on ${itemId(expected)}`,
        ).toContain(itemId(expected))
        selected = expected
      }
      // At the top, another PgUp clamps instead of wrapping to the last row.
      stdin.write('\x1b[5~')
      await tick()
      frame = frameWith(stdout, 'Plugins')
      expect(selectedPickerLine(frame), `PgUp clamp at top in ${modeLabel}`).toContain(itemId(0))
    } finally {
      app.unmount()
      await tick()
    }
  }

  it('pages through /plugins with PgUp/PgDown inline, clamping at both ends', async () => {
    await runPluginPaging(false)
  })

  it('pages through /plugins with PgUp/PgDown fullscreen, clamping at both ends', async () => {
    await runPluginPaging(true)
  })

  it('keeps the active sort mode and selection across a picker refresh', async () => {
    const backend = makeBackend()
    const controller = new SessionController(backend.fake.connection)
    const { app, stdin, stdout } = mount(controller)
    try {
      await tick()
      await runCommand(stdin, '/plugins')
      stdin.write('\t')
      await tick()
      stdin.write('\t')
      await tick()
      stdin.write('\t')
      await tick()
      expect(frameWith(stdout, 'Plugins')).toContain('sort: Custom / Official')

      await typeFilter(stdin, 'tool')
      stdin.write('\x1b[B')
      await tick()
      stdin.write('\x1b[B')
      await tick()
      stdin.write('\r')
      await tick()
      await tick()
      expect(backend.calls.plugin).toEqual([{ entryId: 'include:tool-todo', enabled: false }])
      const frame = frameWith(stdout, 'Plugins')
      expect(frame).toContain('sort: Custom / Official')
      expect(frame).toContain('filter: tool')
      expect(frame).toContain('Disabled tool-todo (live)')
      expect(frame).toContain('[○] [bundle] tool-todo')
      expect(selectedPickerLine(frame)).toContain('tool-todo')
    } finally {
      app.unmount()
      await tick()
    }
  })

  it('expands the Core group in place and shows calm hints for not-installed, locked and read-only rows without RPCs', async () => {
    const backend = makeBackend()
    const controller = new SessionController(backend.fake.connection)
    const { app, stdin, stdout } = mount(controller)
    try {
      await tick()
      await runCommand(stdin, '/plugins')
      await typeFilter(stdin, 'Core (locked)')
      stdin.write('\r')
      await tick()
      let frame = frameWith(stdout, 'Plugins')
      expect(frame).toContain('▾ Hide Core (locked) plugins (2)')
      expect(frame).toContain('agent-loop')
      expect(frame).toContain('[locked]')

      // Filter to the not-installed optional bundle; Enter shows the add hint, no RPC.
      for (let i = 0; i < 16; i += 1) stdin.write('\x7f')
      await tick()
      await typeFilter(stdin, 'dsh-missing-bundle')
      stdin.write('\r')
      await tick()
      frame = frameWith(stdout, 'Plugins')
      expect(frame).toContain('Not installed — run: dsh plugin add @deepseek-ai/dsh-missing-bundle')
      expect(backend.calls.bundle).toEqual([])

      // Locked row hint; no RPC.
      for (let i = 0; i < 20; i += 1) stdin.write('\x7f')
      await tick()
      await typeFilter(stdin, 'agent-loop')
      stdin.write('\r')
      await tick()
      frame = frameWith(stdout, 'Plugins')
      expect(frame).toContain('locked (tui-required) — cannot be toggled')
      expect(backend.calls.plugin).toEqual([])
      expect(backend.calls.bundle).toEqual([])

      // A read-only listing explains itself and never fires a mutation.
      stdin.write('\x1b')
      await tick()
    } finally {
      app.unmount()
      await tick()
    }

    const readOnly = sampleList({ writable: false, hmrActive: false })
    const roFake = makeFakeConnection({
      'plugins/list': () => readOnly,
      'plugins/set-enabled': vi.fn(),
    }, { methods: ['session/cancel', 'plugins/list', 'plugins/set-enabled'] })
    const roController = new SessionController(roFake.connection)
    const second = mount(roController)
    try {
      await tick()
      await runCommand(second.stdin, '/plugins')
      await typeFilter(second.stdin, 'tool-todo')
      second.stdin.write('\r')
      await tick()
      expect(frameWith(second.stdout, 'Plugins')).toContain('Read-only list (no plugin manager in this profile)')
      expect(roFake.calls.filter(call => call[0] === 'plugins/set-enabled')).toEqual([])
    } finally {
      second.app.unmount()
      await tick()
    }
  })

  it('asks Cancel-default confirmation before disabling an enabled Tier 1 plugin and applies directly on re-enable', async () => {
    const backend = makeBackend()
    const controller = new SessionController(backend.fake.connection)
    const { app, stdin, stdout } = mount(controller)
    try {
      await tick()
      await runCommand(stdin, '/plugins')
      await typeFilter(stdin, 'agent-default-model')
      stdin.write('\r')
      await tick()
      let frame = frameWith(stdout, 'Disable plugin?')
      expect(frame).toContain('Disable plugin?')
      expect(frame).toContain('include:agent-default-model (agent-default-model)')
      expect(frame).toContain('changing the active model route may affect the current session')
      expect(frame).toContain('Cancel')
      expect(frame).toContain('Disable')
      expect(backend.calls.plugin).toEqual([])

      // Cancel is row 0: Enter closes with no RPC.
      stdin.write('\r')
      await tick()
      expect(backend.calls.plugin).toEqual([])
      expect(latestFrame(stdout)).not.toContain('Disable plugin?')

      // Reopen, choose Disable (row 1), confirm: the confirm flag rides along.
      await runCommand(stdin, '/plugins')
      await typeFilter(stdin, 'agent-default-model')
      stdin.write('\r')
      await tick()
      stdin.write('\x1b[B')
      await tick()
      stdin.write('\r')
      await tick()
      await tick()
      expect(backend.calls.plugin).toEqual([
        { entryId: 'include:agent-default-model', enabled: false, confirm: true },
      ])
      frame = frameWith(stdout, 'Plugins')
      expect(frame).toContain('Plugins')
      expect(frame).toContain('Disabled agent-default-model (live)')
      expect(frame).toContain('[○] [⚠] [profile] agent-default-model')

      // The confirmed disable reopened the picker with an empty filter; narrow again.
      await typeFilter(stdin, 'agent-default-model')
      // Re-enabling a disabled Tier 1 plugin applies directly without a confirm step.
      stdin.write('\r')
      await tick()
      await tick()
      expect(backend.calls.plugin).toEqual([
        { entryId: 'include:agent-default-model', enabled: false, confirm: true },
        { entryId: 'include:agent-default-model', enabled: true },
      ])
      expect(frameWith(stdout, 'Plugins')).toContain('Enabled agent-default-model (live)')
    } finally {
      app.unmount()
      await tick()
    }
  })

  it('toggles an installed optional bundle and shows applied hints', async () => {
    const backend = makeBackend()
    const controller = new SessionController(backend.fake.connection)
    const { app, stdin, stdout } = mount(controller)
    try {
      await tick()
      await runCommand(stdin, '/plugins')
      await typeFilter(stdin, 'dsh-exp-bundle')
      stdin.write('\r')
      await tick()
      await tick()
      expect(backend.calls.bundle).toEqual([{ name: '@deepseek-ai/dsh-exp-bundle', enabled: true }])
      const frame = frameWith(stdout, 'Plugins')
      expect(frame).toContain('Enabled @deepseek-ai/dsh-exp-bundle (live)')
      expect(frame).toContain('[●] [bundle] @deepseek-ai/dsh-exp-bundle')
    } finally {
      app.unmount()
      await tick()
    }
  })

  it('toggles an installation-shipped optional bundle not declared as a profile dependency', async () => {
    const list = sampleList({
      bundles: [
        bundle({
          name: '@deepseek-ai/dsh-timeline',
          title: 'Timeline',
          description: 'Replace Todo in long-running sessions',
          enabled: false,
          installed: false,
          official: true,
          availability: 'installation',
          tier: 'optional',
          readOnlyReason: undefined,
          rowIds: [],
        }),
        bundle({
          name: '@deepseek-ai/dsh-on-demand',
          title: 'On-demand bundle',
          description: 'Installed separately',
          enabled: false,
          installed: false,
          official: true,
          availability: 'on-demand',
          tier: 'optional',
          readOnlyReason: undefined,
          rowIds: [],
        }),
      ],
    })
    const backend = makeBackend({ initial: list })
    const controller = new SessionController(backend.fake.connection)
    const { app, stdin, stdout } = mount(controller)
    try {
      await tick()
      await runCommand(stdin, '/plugins')
      let frame = frameWith(stdout, 'Plugins')
      expect(frame).toContain('[○] [bundle] @deepseek-ai/dsh-timeline')
      expect(frame).not.toContain('[↗] [bundle] @deepseek-ai/dsh-timeline')
      expect(frame).toContain('[↗] [bundle] @deepseek-ai/dsh-on-demand')

      await typeFilter(stdin, 'dsh-timeline')
      stdin.write('\r')
      await tick()
      await tick()
      expect(backend.calls.bundle).toEqual([{ name: '@deepseek-ai/dsh-timeline', enabled: true }])
      frame = frameWith(stdout, 'Plugins')
      expect(frame).toContain('Enabled @deepseek-ai/dsh-timeline (live)')
      expect(frame).toContain('[●] [bundle] @deepseek-ai/dsh-timeline')

      // A genuinely on-demand/missing bundle still shows the install hint and sends no RPC.
      for (let i = 0; i < 16; i += 1) stdin.write('\x7f')
      await tick()
      await typeFilter(stdin, 'dsh-on-demand')
      stdin.write('\r')
      await tick()
      frame = frameWith(stdout, 'Plugins')
      expect(frame).toContain('Not installed — run: dsh plugin add @deepseek-ai/dsh-on-demand')
      expect(frame).toContain('[↗] [bundle] @deepseek-ai/dsh-on-demand')
      expect(backend.calls.bundle).toEqual([{ name: '@deepseek-ai/dsh-timeline', enabled: true }])
    } finally {
      app.unmount()
      await tick()
    }
  })

  it('pins the restart action after restart-required, reminds on Esc, reconnects and reports the outcome', async () => {
    const backend = makeBackend({ modes: ['restart-required'] })
    const oldClose = vi.fn(async () => {})
    ;(backend.fake.connection as unknown as { close: () => Promise<void> }).close = oldClose
    const newBackend = makeBackend()
    let factoryCalls = 0
    const controller = new SessionController(backend.fake.connection, {
      reconnectFactory: async () => {
        factoryCalls += 1
        return newBackend.fake.connection
      },
    })
    const { app, stdin, stdout } = mount(controller)
    try {
      await tick()
      await runCommand(stdin, '/plugins')
      await typeFilter(stdin, 'tool-todo')
      stdin.write('\r')
      await tick()
      await tick()
      let frame = frameWith(stdout, 'Plugins')
      expect(frame).toContain('Saved tool-todo — select "Restart & resume session" to apply')
      expect(frame).toContain('↻ Restart & resume session')
      expect(frame).toContain('saved changes await restart')

      // Esc closes the picker and leaves one dim reminder notice.
      stdin.write('\x1b')
      await tick()
      const notices = controller.getSnapshot().items.filter(item => item.kind === 'notice')
      expect(notices.some(item => item.text.includes(PLUGIN_RESTART_REMINDER) && item.style === 'dim')).toBe(true)
      expect(latestFrame(stdout)).not.toContain('Plugins')

      // Reopen: the restart row is pinned first; Enter reconnects and reports a fresh session.
      await runCommand(stdin, '/plugins')
      frame = frameWith(stdout, 'Plugins')
      expect(frame).toContain('↻ Restart & resume session')
      stdin.write('\r')
      await tick()
      await tick()
      expect(factoryCalls).toBe(1)
      expect(oldClose).toHaveBeenCalledTimes(1)
      expect(newBackend.fake.calls.some(call => call[0] === 'session/resume')).toBe(false)
      expect(controller.getSnapshot().items.some(item =>
        item.kind === 'notice' && item.text === PLUGIN_RECONNECT_NEW_NOTICE)).toBe(true)
      expect(latestFrame(stdout)).not.toContain('↻ Restart & resume session')
    } finally {
      app.unmount()
      await tick()
    }
  })

  it('shows overridden, busy and error hints without closing the picker', async () => {
    const overridden = makeBackend({ modes: ['overridden'] })
    const overriddenController = new SessionController(overridden.fake.connection)
    const overriddenMount = mount(overriddenController)
    try {
      await tick()
      await runCommand(overriddenMount.stdin, '/plugins')
      await typeFilter(overriddenMount.stdin, 'tool-todo')
      overriddenMount.stdin.write('\r')
      await tick()
      await tick()
      let frame = frameWith(overriddenMount.stdout, 'Plugins')
      expect(frame).toContain('Higher-priority patch overrides tool-todo')
      expect(frame).toContain('~/.dsh/cordis.patch.yml')
      expect(frame).toContain('config.toml patches')
      expect(frame).toContain('Plugins')
    } finally {
      overriddenMount.app.unmount()
      await tick()
    }

    const busyBackend = makeBackend()
    const busyController = new SessionController(busyBackend.fake.connection)
    const busyMount = mount(busyController)
    try {
      await tick()
      busyBackend.fake.notify('session.status', {
        sessionId: busyController.getSnapshot().sessionId, status: 'running',
      })
      await runCommand(busyMount.stdin, '/plugins')
      await typeFilter(busyMount.stdin, 'tool-todo')
      busyMount.stdin.write('\r')
      await tick()
      const frame = frameWith(busyMount.stdout, 'Plugins')
      expect(frame).toContain('A turn is running — wait for it to finish before changing plugins')
      expect(busyBackend.calls.plugin).toEqual([])
      expect(frame).toContain('Plugins')
    } finally {
      busyMount.app.unmount()
      await tick()
    }

    const errorBackend = makeBackend({ modes: ['throw'] })
    const errorController = new SessionController(errorBackend.fake.connection)
    const errorMount = mount(errorController)
    try {
      await tick()
      await runCommand(errorMount.stdin, '/plugins')
      await typeFilter(errorMount.stdin, 'tool-todo')
      errorMount.stdin.write('\r')
      await tick()
      const frame = frameWith(errorMount.stdout, 'Plugins')
      expect(frame).toContain('Change failed: bridge exploded')
      expect(frame).toContain('Plugins')
    } finally {
      errorMount.app.unmount()
      await tick()
    }
  })
})
