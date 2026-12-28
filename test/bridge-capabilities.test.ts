import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import {
  advertisedMethods,
  advertisedNotifications,
  bridgeCapabilities,
  NOTIFICATIONS,
  probeServiceAvailability,
  PROTOCOL_VERSION,
  type BridgeServiceAvailability,
} from '../src/bridge/capabilities.js'

/** Every verb the bridge implements regardless of what the profile mounts. */
const ALWAYS_AVAILABLE = [
  'session/cancel',
  'session/close',
  'session/steer',
  'session/list',
  'session/set-config',
  'session/history',
  'session/context',
  'llm/catalog',
  'llm/model',
]

/**
 * Verbs each optional service adds on its own, in advertisement order.
 *
 * `subagents` and `agents` add none by themselves: the subagent runner gates only its
 * progress channel, and the DST `/btw` verbs need `sessionData` *and* `agents` together
 * (see the composite-requirement test below). `flareBtw` and `flareBtwCancel` add none on
 * their own either: each gates one Flare side-question verb on top of `flare` (the Flare
 * agent plugin's `runBtw` / `cancelBtw` on the provider service — review S08).
 */
const SERVICE_METHODS: Record<keyof BridgeServiceAvailability, string[]> = {
  sessionData: ['session/fork'],
  permissionPresets: ['permission/catalog', 'session/set-permission'],
  agentPresets: ['preset/list', 'preset/select'],
  flare: ['flare/allow-session', 'flare/discover-servers', 'flare/set-endpoint'],
  flareBtw: [],
  flareBtwCancel: [],
  flareInterruptTool: [],
  flareAnswerFormat: [],
  flareCompactionThreshold: [],
  subagents: [],
  subagentList: ['dst/subagents'],
  subagentTranscript: ['dst/subagent-transcript'],
  subagentSteer: ['dst/subagent-steer'],
  subagentCancel: ['dst/subagent-cancel'],
  jobs: ['dst/jobs'],
  jobKill: ['dst/job-kill'],
  agents: [],
  skills: ['dst/skills'],
  mcpManager: ['dst/mcp'],
  mcpResources: ['dst/mcp'],
  sessionTitle: ['session/rename'],
  sessionSearch: ['session/search'],
  sessionDelete: ['session/delete'],
  tools: ['session/tool-filter'],
  loader: ['plugins/list'],
  pluginManager: ['plugins/list', 'plugins/set-enabled'],
  pluginManagerBundles: ['plugins/set-bundle-enabled'],
  timeline: ['timeline/state'],
}

/** Notification channels each optional service adds (the always-on stream is implicit). */
const SERVICE_NOTIFICATIONS: Record<keyof BridgeServiceAvailability, string[]> = {
  sessionData: [],
  permissionPresets: [],
  agentPresets: [],
  flare: ['dsh-tui/worker-progress', 'dsh-tui/trunk-progress'],
  flareBtw: [],
  flareBtwCancel: [],
  flareInterruptTool: [],
  flareAnswerFormat: [],
  flareCompactionThreshold: [],
  subagents: ['dsh-tui/subagent-progress'],
  subagentList: [],
  subagentTranscript: [],
  subagentSteer: [],
  subagentCancel: [],
  jobs: [],
  jobKill: [],
  agents: [],
  skills: [],
  mcpManager: [],
  mcpResources: [],
  sessionTitle: [],
  sessionSearch: [],
  sessionDelete: [],
  tools: [],
  loader: [],
  pluginManager: ['dsh-tui/capabilities-changed'],
  pluginManagerBundles: [],
  timeline: ['dsh-tui/timeline'],
}

/** Every verb the bridge implements, in the order its capabilities list them. */
const ALL_METHODS = [
  'session/cancel',
  'session/close',
  'session/steer',
  'session/list',
  'session/set-config',
  'session/history',
  'session/context',
  'session/rename',
  'session/tool-filter',
  'session/fork',
  'session/search',
  'session/delete',
  'llm/catalog',
  'llm/model',
  'permission/catalog',
  'session/set-permission',
  'preset/list',
  'preset/select',
  'plugins/list',
  'plugins/set-enabled',
  'plugins/set-bundle-enabled',
  'dst/btw',
  'dst/btw-cancel',
  'dst/skills',
  'dst/mcp',
  'dst/subagent-cancel',
  'dst/subagents',
  'dst/subagent-transcript',
  'dst/subagent-steer',
  'dst/jobs',
  'dst/job-kill',
  'timeline/state',
  'flare/allow-session',
  'flare/btw',
  'flare/btw-cancel',
  'flare/discover-servers',
  'flare/interrupt-tool',
  'flare/set-answer-format',
  'flare/set-compaction-threshold',
  'flare/set-endpoint',
]

const SERVICES = Object.keys(SERVICE_METHODS) as Array<keyof BridgeServiceAvailability>

describe('bridge capability advertisement (audit B16 + profile isolation)', () => {
  it('advertises only the unconditional verbs when nothing optional is mounted', () => {
    // No availability given at all: nothing optional is on, so nothing optional is listed.
    expect(advertisedMethods()).toEqual(ALWAYS_AVAILABLE)
    expect(advertisedMethods({})).toEqual(ALWAYS_AVAILABLE)
    const off: BridgeServiceAvailability = {
      sessionData: false,
      permissionPresets: false,
      agentPresets: false,
      flare: false,
      flareBtw: false,
      flareBtwCancel: false,
      flareInterruptTool: false,
      flareAnswerFormat: false,
      flareCompactionThreshold: false,
      subagents: false,
      subagentList: false,
      subagentTranscript: false,
      subagentSteer: false,
      subagentCancel: false,
      jobs: false,
      jobKill: false,
      agents: false,
      skills: false,
      mcpManager: false,
      mcpResources: false,
      sessionTitle: false,
      sessionSearch: false,
      sessionDelete: false,
      tools: false,
      loader: false,
      pluginManager: false,
      pluginManagerBundles: false,
      timeline: false,
    }
    expect(advertisedMethods(off)).toEqual(ALWAYS_AVAILABLE)
    // An unknown flag cannot add a verb.
    expect(advertisedMethods({ sessionData: false, other: true } as unknown as BridgeServiceAvailability))
      .toEqual(ALWAYS_AVAILABLE)
  })

  it('each optional service unlocks exactly its own verbs', () => {
    // `dst/mcp` has two interchangeable sources: either the manager or the resource runtime
    // is enough, so the cross-check below exempts that shared verb between the pair.
    const shared = new Set<keyof BridgeServiceAvailability>(['mcpManager', 'mcpResources', 'loader', 'pluginManager'])
    for (const service of SERVICES) {
      const methods = advertisedMethods({ [service]: true })
      for (const verb of SERVICE_METHODS[service]) expect(methods, `${service} adds ${verb}`).toContain(verb)
      for (const other of SERVICES) {
        if (other === service) continue
        if (shared.has(service) && shared.has(other)) continue
        for (const verb of SERVICE_METHODS[other]) expect(methods, `${service} must not add ${verb}`).not.toContain(verb)
      }
      expect(methods.filter(method => !ALWAYS_AVAILABLE.includes(method))).toEqual(
        SERVICE_METHODS[service],
      )
      expect(methods).toHaveLength(ALWAYS_AVAILABLE.length + SERVICE_METHODS[service].length)
    }
  })

  it('advertises the full verb list in declaration order when every service is mounted', () => {
    const all: BridgeServiceAvailability = {
      sessionData: true,
      permissionPresets: true,
      agentPresets: true,
      flare: true,
      flareBtw: true,
      flareBtwCancel: true,
      flareInterruptTool: true,
      flareAnswerFormat: true,
      flareCompactionThreshold: true,
      subagents: true,
      subagentList: true,
      subagentTranscript: true,
      subagentSteer: true,
      subagentCancel: true,
      jobs: true,
      jobKill: true,
      agents: true,
      skills: true,
      mcpManager: true,
      mcpResources: true,
      sessionTitle: true,
      sessionSearch: true,
      sessionDelete: true,
      tools: true,
      loader: true,
      pluginManager: true,
      pluginManagerBundles: true,
      timeline: true,
    }
    expect(advertisedMethods(all)).toEqual(ALL_METHODS)
    expect(advertisedMethods(all)).toHaveLength(40)
  })

  it('gates the DST /btw verbs on sessionData plus agents, never on the subagent runner', () => {
    // `/btw` on a DSH-base profile forks the transcript through `sessionData` and starts
    // the ephemeral child through `agents.createFromData`; the subagent runner is only
    // what emits `dsh-tui/subagent-progress`. Neither half of the pair is enough, and the
    // runner alone adds no verb at all.
    const half = [
      { sessionData: true },
      { agents: true },
      { subagents: true },
      { sessionData: true, subagents: true },
      { agents: true, subagents: true },
      { flare: true, sessionData: true },
    ] as BridgeServiceAvailability[]
    for (const availability of half) {
      const methods = advertisedMethods(availability)
      expect(methods, JSON.stringify(availability)).not.toContain('dst/btw')
      expect(methods, JSON.stringify(availability)).not.toContain('dst/btw-cancel')
    }
    const both = [
      { sessionData: true, agents: true },
      { sessionData: true, agents: true, subagents: true },
      { sessionData: true, agents: true, flare: true },
    ] as BridgeServiceAvailability[]
    for (const availability of both) {
      const methods = advertisedMethods(availability)
      expect(methods, JSON.stringify(availability)).toContain('dst/btw')
      expect(methods, JSON.stringify(availability)).toContain('dst/btw-cancel')
    }
    // The pair is advertised in declaration order, after `preset/select` and before the
    // `flare/*` verbs, whichever other services are mounted alongside.
    const ordered = advertisedMethods({ sessionData: true, agents: true, flare: true })
    expect(ordered.indexOf('dst/btw')).toBeLessThan(ordered.indexOf('flare/allow-session'))
    expect(ordered.indexOf('dst/btw-cancel')).toBe(ordered.indexOf('dst/btw') + 1)
    // The runner gates only its own stream: a profile with `sessionData` + `agents` but no
    // `subagents` advertises the verbs and no subagent channel.
    expect(advertisedNotifications({ sessionData: true, agents: true })).toEqual(['dsh-tui/stream'])
    expect(advertisedNotifications({ subagents: true })).toEqual([
      'dsh-tui/stream',
      'dsh-tui/subagent-progress',
    ])
  })

  it('each optional service unlocks exactly its own notification channels', () => {
    for (const service of SERVICES) {
      const notifications = advertisedNotifications({ [service]: true })
      for (const channel of SERVICE_NOTIFICATIONS[service]) {
        expect(notifications, `${service} adds ${channel}`).toContain(channel)
      }
      for (const other of SERVICES) {
        if (other === service) continue
        for (const channel of SERVICE_NOTIFICATIONS[other]) {
          expect(notifications, `${service} must not add ${channel}`).not.toContain(channel)
        }
      }
      expect(notifications.filter(channel => channel !== 'dsh-tui/stream')).toEqual(SERVICE_NOTIFICATIONS[service])
    }
  })

  it('advertises session/fork in its usual place when the profile mounts sessionData', () => {
    const methods = advertisedMethods({ sessionData: true })
    expect(methods).toEqual([
      'session/cancel',
      'session/close',
      'session/steer',
      'session/list',
      'session/set-config',
      'session/history',
      'session/context',
      'session/fork',
      'llm/catalog',
      'llm/model',
    ])
  })

  it('advertises only dsh-tui/stream unless a profile service that emits a stream is mounted', () => {
    // The Flare progress streams exist only with the Flare plugin, the subagent stream
    // only with the `subagents` service; nothing else adds either.
    expect(advertisedNotifications()).toEqual(['dsh-tui/stream'])
    expect(advertisedNotifications({})).toEqual(['dsh-tui/stream'])
    expect(advertisedNotifications({ sessionData: true, permissionPresets: true, agentPresets: true }))
      .toEqual(['dsh-tui/stream'])
    expect(advertisedNotifications({ flare: false, subagents: false })).toEqual(['dsh-tui/stream'])
    // With the Flare provider: its two streams, in declaration order.
    expect(advertisedNotifications({ flare: true })).toEqual([
      'dsh-tui/stream',
      'dsh-tui/worker-progress',
      'dsh-tui/trunk-progress',
    ])
    // With the subagent runner (a DSH-base profile): only the subagent stream.
    expect(advertisedNotifications({ subagents: true })).toEqual([
      'dsh-tui/stream',
      'dsh-tui/subagent-progress',
    ])
    // Timeline's compact summary stream is gated on its own optional service.
    expect(advertisedNotifications({ timeline: true })).toEqual(['dsh-tui/stream', 'dsh-tui/timeline'])
    // All optional stream sources mounted: every channel, in declaration order.
    expect(advertisedNotifications({ flare: true, subagents: true, timeline: true, pluginManager: true })).toEqual([...NOTIFICATIONS])
  })

  it('bridgeCapabilities carries the version and the profile-gated methods and notifications', () => {
    expect(bridgeCapabilities()).toEqual({
      version: PROTOCOL_VERSION,
      methods: ALWAYS_AVAILABLE,
      notifications: ['dsh-tui/stream'],
    })
    expect(bridgeCapabilities({ sessionData: true })).toEqual({
      version: PROTOCOL_VERSION,
      methods: advertisedMethods({ sessionData: true }),
      notifications: ['dsh-tui/stream'],
    })
    // A plain DSH profile (all services off): core verbs only, stream only.
    expect(bridgeCapabilities({
      sessionData: false, permissionPresets: false, agentPresets: false, flare: false,
      flareBtw: false, flareBtwCancel: false, flareInterruptTool: false, flareAnswerFormat: false, flareCompactionThreshold: false,
      subagents: false, subagentList: false, subagentTranscript: false, subagentSteer: false,
      subagentCancel: false,
      jobs: false, jobKill: false,
      agents: false, skills: false, mcpManager: false,
      sessionTitle: false, sessionSearch: false, sessionDelete: false, tools: false,
    })).toEqual({ version: PROTOCOL_VERSION, methods: ALWAYS_AVAILABLE, notifications: ['dsh-tui/stream'] })
    // A Flare profile (everything the Flare provider needs — including its agent plugin,
    // which is what adds `runBtw` / `cancelBtw` — no subagent runner and no ephemeral-agent
    // probe): all the Flare verbs, and only its own two streams.
    const flareProfile = bridgeCapabilities({
      sessionData: true,
      permissionPresets: true,
      agentPresets: true,
      flare: true,
      flareBtw: true,
      flareBtwCancel: true,
      flareInterruptTool: true,
      flareAnswerFormat: true,
      flareCompactionThreshold: true,
      subagents: false,
      agents: false,
      skills: false,
      mcpManager: false,
      sessionTitle: false,
    })
    expect(flareProfile).toEqual({
      version: PROTOCOL_VERSION,
      methods: advertisedMethods({
        sessionData: true, permissionPresets: true, agentPresets: true,
        flare: true, flareBtw: true, flareBtwCancel: true, flareInterruptTool: true, flareAnswerFormat: true,
        flareCompactionThreshold: true,
      }),
      notifications: ['dsh-tui/stream', 'dsh-tui/worker-progress', 'dsh-tui/trunk-progress'],
    })
    expect(flareProfile.methods).toContain('flare/btw')
    expect(flareProfile.methods).toContain('flare/btw-cancel')
    expect(flareProfile.methods).toContain('flare/interrupt-tool')
    expect(flareProfile.methods).toContain('flare/set-compaction-threshold')
    expect(flareProfile.methods).not.toContain('dst/btw')
    // A DSH-base profile (`dsh-base` + `subagents` + the agent loop's `agents`): the core
    // verbs, session/fork, dst/btw and the subagent stream.
    const dstProfile = bridgeCapabilities({
      sessionData: true,
      permissionPresets: true,
      agentPresets: true,
      flare: false,
      subagents: true,
      agents: true,
      skills: true,
      mcpManager: false,
      sessionTitle: true,
    })
    expect(dstProfile).toEqual({
      version: PROTOCOL_VERSION,
      methods: advertisedMethods({
        sessionData: true, permissionPresets: true, agentPresets: true, subagents: true, agents: true,
        skills: true, mcpManager: false, sessionTitle: true,
      }),
      notifications: ['dsh-tui/stream', 'dsh-tui/subagent-progress'],
    })
    expect(dstProfile.methods).toContain('dst/btw')
    expect(dstProfile.methods).toContain('dst/btw-cancel')
    expect(dstProfile.methods).toContain('dst/skills')
    expect(dstProfile.methods).not.toContain('dst/mcp')
    expect(dstProfile.methods).toContain('session/rename')
    expect(dstProfile.methods).not.toContain('flare/btw')
  })

  it('carries the opaque profile bag only when the bridge reports one (v0.6.1)', () => {
    const availability: BridgeServiceAvailability = { flare: true }
    // Nothing to report: the block is exactly the three protocol fields, no empty bag.
    expect('profile' in bridgeCapabilities(availability)).toBe(false)
    expect('profile' in bridgeCapabilities()).toBe(false)
    // The bridge advertises the mounted provider's `allowUnsafe` config untouched; the core
    // never interprets it (the Flare profile reads it for the footer badge).
    const withProfile = bridgeCapabilities(availability, { allowUnsafe: true })
    expect(withProfile.profile).toEqual({ allowUnsafe: true })
    expect(withProfile.methods).toEqual(advertisedMethods(availability))
    expect(bridgeCapabilities(availability, { allowUnsafe: false }).profile).toEqual({ allowUnsafe: false })
  })

  it('a provider-only Flare profile advertises no Flare side-question verbs (S08)', () => {
    // `llm-flare` mounted without `flare-agent`: the `flare` service exists, so every verb
    // and stream that only needs the provider is advertised — but `flare/btw` and
    // `flare/btw-cancel` are served by the agent plugin on that service and would only
    // fail, so neither is offered.
    const providerOnly: BridgeServiceAvailability = {
      sessionData: true, permissionPresets: true, agentPresets: true, flare: true,
      skills: false, mcpManager: false, sessionTitle: false,
    }
    const methods = advertisedMethods(providerOnly)
    expect(methods).toEqual(expect.arrayContaining(['flare/allow-session', 'flare/discover-servers', 'flare/set-endpoint']))
    expect(methods).not.toContain('flare/btw')
    expect(methods).not.toContain('flare/btw-cancel')
    expect(methods).not.toContain('flare/interrupt-tool')
    expect(methods).not.toContain('dst/skills')
    expect(methods).not.toContain('dst/mcp')
    // The provider's own notification streams still exist: they relay the provider, not the
    // agent plugin.
    expect(advertisedNotifications(providerOnly)).toEqual([
      'dsh-tui/stream',
      'dsh-tui/worker-progress',
      'dsh-tui/trunk-progress',
    ])
    // Each verb is gated on its own function: one without the other advertises exactly the
    // one it can serve.
    const btwOnly = advertisedMethods({ flare: true, flareBtw: true })
    expect(btwOnly).toContain('flare/btw')
    expect(btwOnly).not.toContain('flare/btw-cancel')
    const cancelOnly = advertisedMethods({ flare: true, flareBtwCancel: true })
    expect(cancelOnly).toContain('flare/btw-cancel')
    expect(cancelOnly).not.toContain('flare/btw')
    // A flag on its own never substitutes for the provider service.
    expect(advertisedMethods({ flareBtw: true, flareBtwCancel: true })).toEqual(ALWAYS_AVAILABLE)
    // Both present: the pair sits in declaration order, after `flare/allow-session` and
    // before `flare/discover-servers`.
    const agentMounted = advertisedMethods({ flare: true, flareBtw: true, flareBtwCancel: true })
    expect(agentMounted).toEqual(expect.arrayContaining(['flare/btw', 'flare/btw-cancel']))
    expect(agentMounted.indexOf('flare/btw')).toBe(agentMounted.indexOf('flare/allow-session') + 1)
    expect(agentMounted.indexOf('flare/btw-cancel')).toBe(agentMounted.indexOf('flare/btw') + 1)
    expect(agentMounted.indexOf('flare/btw-cancel')).toBeLessThan(agentMounted.indexOf('flare/discover-servers'))
  })

  it('probeServiceAvailability reads each Flare side-question verb off the provider (S08)', () => {
    const lookup = (services: Record<string, unknown>) =>
      (name: string): unknown => services[name]

    // Provider-only: the `flare` service exists with `allowSession` (what the provider
    // plugin provides) and no `runBtw` / `cancelBtw` (what the agent plugin adds).
    const provider = {
      allowSession() {}, allowSessionOf() {}, setEndpoint() {}, setCompactionThreshold() {},
    }
    const providerOnly = probeServiceAvailability(lookup({ flare: provider }))
    expect(providerOnly.flare).toBe(true)
    expect(providerOnly.flareBtw).toBe(false)
    expect(providerOnly.flareBtwCancel).toBe(false)
    expect(providerOnly.flareInterruptTool).toBe(false)
    expect(providerOnly.flareAnswerFormat).toBe(false)
    expect(providerOnly.flareCompactionThreshold).toBe(false)
    const providerMethods = advertisedMethods(providerOnly)
    expect(providerMethods).toContain('flare/allow-session')
    expect(providerMethods).not.toContain('flare/btw')
    expect(providerMethods).not.toContain('flare/btw-cancel')
    expect(providerMethods).not.toContain('flare/interrupt-tool')

    // The Flare agent plugin present: both functions are on the service, so both verbs are
    // advertised.
    const full = {
      allowSession() {},
      runBtw() {},
      cancelBtw() {},
      interruptActiveTool() {},
      setAnswerFormat() {},
      setCompactionThreshold() {},
    }
    const mounted = probeServiceAvailability(lookup({
      flare: full,
      compaction: { setCompactionThreshold() {} },
    }))
    expect(mounted).toMatchObject({
      flare: true, flareBtw: true, flareBtwCancel: true, flareInterruptTool: true, flareAnswerFormat: true,
      flareCompactionThreshold: true,
    })
    expect(advertisedMethods(mounted)).toEqual(
      expect.arrayContaining(['flare/btw', 'flare/btw-cancel']),
    )
    // Each verb is probed on its own function, and a non-callable property is not one.
    const one = probeServiceAvailability(lookup({ flare: { runBtw() {}, cancelBtw: 'yes' } }))
    expect(one).toMatchObject({
      flare: true, flareBtw: true, flareBtwCancel: false, flareInterruptTool: false, flareAnswerFormat: false,
      flareCompactionThreshold: false,
    })
    // No flare service at all: the provider verbs are off whatever else is mounted.
    const none = probeServiceAvailability(lookup({}))
    expect(none).toMatchObject({
      flare: false, flareBtw: false, flareBtwCancel: false, flareInterruptTool: false, flareAnswerFormat: false,
      flareCompactionThreshold: false,
    })
    expect(advertisedMethods(none)).toEqual(ALWAYS_AVAILABLE)

    // The other probes stay the narrow function checks the handlers make.
    const everything = probeServiceAvailability(lookup({
      sessionData: { open() {} },
      permissionPresets: { catalog() {} },
      agentPresets: { list() {} },
      flare: full,
      compaction: { setCompactionThreshold() {} },
      subagents: { interrupt() {}, listDescendants() {}, sendMessage() {} },
      sessions: { get() {} },
      jobs: { list() {}, kill() {} },
      agents: { createFromData() {} },
      skills: { list() {} },
      mcpManager: { list() {} },
      mcpResources: {},
      sessionTitle: { rename() {} },
      sessionSearch: { search() {}, capabilities: () => ({ enabled: true }) },
      sessionPersistence: { capabilities: () => ({ delete: true }), reserveDeletion() {} },
      tools: { getAll() {} },
    }))
    expect(everything).toEqual({
      sessionData: true,
      permissionPresets: true,
      agentPresets: true,
      flare: true,
      flareBtw: true,
      flareBtwCancel: true,
      flareInterruptTool: true,
      flareAnswerFormat: true,
      flareCompactionThreshold: true,
      subagents: true,
      subagentList: true,
      subagentTranscript: true,
      subagentSteer: true,
      subagentCancel: true,
      jobs: true,
      jobKill: true,
      agents: true,
      skills: true,
      mcpManager: true,
      mcpResources: true,
      sessionTitle: true,
      sessionSearch: true,
      sessionDelete: true,
      tools: true,
      loader: false,
      pluginManager: false,
      pluginManagerBundles: false,
      timeline: false,
    })
    expect(probeServiceAvailability(lookup({
      sessionData: {},
      permissionPresets: {},
      agentPresets: { select: 'no' },
      subagents: {},
      jobs: {},
      agents: {},
      skills: {},
      mcpManager: {},
      mcpResources: {},
      sessionTitle: {},
      sessionSearch: {},
      sessionPersistence: { capabilities: () => ({ delete: false }), reserveDeletion() {} },
      tools: {},
    }))).toEqual({
      sessionData: false,
      permissionPresets: false,
      agentPresets: false,
      flare: false,
      flareBtw: false,
      flareBtwCancel: false,
      flareInterruptTool: false,
      flareAnswerFormat: false,
      flareCompactionThreshold: false,
      subagents: true,
      subagentList: false,
      subagentTranscript: false,
      subagentSteer: false,
      subagentCancel: false,
      jobs: false,
      jobKill: false,
      agents: false,
      skills: false,
      mcpManager: false,
      mcpResources: true,
      sessionTitle: false,
      sessionSearch: false,
      sessionDelete: false,
      tools: false,
      loader: false,
      pluginManager: false,
      pluginManagerBundles: false,
      timeline: false,
    })
  })

  it('probes timeline/state and dsh-tui/timeline on the timeline service plus sessionProjections', () => {
    const lookup = (services: Record<string, unknown>) =>
      (name: string): unknown => services[name]
    expect(probeServiceAvailability(lookup({})).timeline).toBe(false)
    expect(probeServiceAvailability(lookup({ timeline: { stateOf() {} } })).timeline).toBe(false)
    expect(probeServiceAvailability(lookup({ sessionProjections: { getProjections() {} } })).timeline).toBe(false)
    const mounted = probeServiceAvailability(lookup({
      timeline: { stateOf() {} },
      sessionProjections: { getProjections() {} },
    }))
    expect(mounted.timeline).toBe(true)
    expect(advertisedMethods(mounted)).toContain('timeline/state')
    expect(advertisedNotifications(mounted)).toContain('dsh-tui/timeline')
    // Both probes require callable functions, not mere service presence.
    expect(probeServiceAvailability(lookup({
      timeline: { stateOf: true },
      sessionProjections: { getProjections() {} },
    })).timeline).toBe(false)
    expect(probeServiceAvailability(lookup({
      timeline: { stateOf() {} },
      sessionProjections: { getProjections: true },
    })).timeline).toBe(false)
  })

  it('gates flare/set-answer-format on the provider function beside the flare service (Wave 4B)', () => {
    // The verb is served by the Flare provider service's `setAnswerFormat` hook: neither
    // the flag alone nor the service alone advertises it, and a provider without the hook
    // (an older plugin) advertises no verb it could only fail.
    expect(advertisedMethods({ flare: true })).not.toContain('flare/set-answer-format')
    expect(advertisedMethods({ flareAnswerFormat: true })).not.toContain('flare/set-answer-format')
    expect(advertisedMethods({ flare: true, flareAnswerFormat: true })).toContain('flare/set-answer-format')
    const withHook = probeServiceAvailability(name => (name === 'flare' ? { setAnswerFormat() {} } : undefined))
    expect(withHook.flareAnswerFormat).toBe(true)
    expect(advertisedMethods(withHook)).toContain('flare/set-answer-format')
    const withoutHook = probeServiceAvailability(name => (name === 'flare' ? { allowSession() {} } : undefined))
    expect(withoutHook.flareAnswerFormat).toBe(false)
    expect(advertisedMethods(withoutHook)).not.toContain('flare/set-answer-format')
  })

  it('gates flare/set-compaction-threshold on callable setters on both provider and flare-compaction', () => {
    expect(advertisedMethods({ flare: true })).not.toContain('flare/set-compaction-threshold')
    expect(advertisedMethods({ flareCompactionThreshold: true })).not.toContain('flare/set-compaction-threshold')
    expect(advertisedMethods({ flare: true, flareCompactionThreshold: true }))
      .toContain('flare/set-compaction-threshold')
    const provider = { setCompactionThreshold() {} }
    const engine = { setCompactionThreshold() {} }
    const withHooks = probeServiceAvailability(name => (
      name === 'flare' ? provider : name === 'compaction' ? engine : undefined
    ))
    expect(withHooks.flareCompactionThreshold).toBe(true)
    expect(advertisedMethods(withHooks)).toContain('flare/set-compaction-threshold')
    // A provider-only Flare profile (no flare-compaction engine) must not advertise it.
    const providerOnly = probeServiceAvailability(name => (name === 'flare' ? provider : undefined))
    expect(providerOnly.flareCompactionThreshold).toBe(false)
    expect(advertisedMethods(providerOnly)).not.toContain('flare/set-compaction-threshold')
    // A mounted engine without the provider hook must not advertise it either.
    const engineOnly = probeServiceAvailability(name => (name === 'compaction' ? engine : undefined))
    expect(engineOnly.flareCompactionThreshold).toBe(false)
    expect(advertisedMethods(engineOnly)).not.toContain('flare/set-compaction-threshold')
    // A basic compaction engine (config only, no safe setter) is not a Flare engine.
    const basicEngine = probeServiceAvailability(name => (
      name === 'flare' ? provider
        : name === 'compaction' ? { config: { thresholdRatio: 0.85, retainRatio: 0.2 } } : undefined
    ))
    expect(basicEngine.flareCompactionThreshold).toBe(false)
    expect(advertisedMethods(basicEngine)).not.toContain('flare/set-compaction-threshold')
    const withoutHook = probeServiceAvailability(name => (
      name === 'flare' ? { setAnswerFormat() {} } : name === 'compaction' ? engine : undefined
    ))
    expect(withoutHook.flareCompactionThreshold).toBe(false)
    expect(advertisedMethods(withoutHook)).not.toContain('flare/set-compaction-threshold')
    // Non-callable properties never advertise the verb.
    const nonCallable = probeServiceAvailability(name => (
      name === 'flare' ? { setCompactionThreshold: true } : name === 'compaction' ? engine : undefined
    ))
    expect(nonCallable.flareCompactionThreshold).toBe(false)
    const nonCallableEngine = probeServiceAvailability(name => (
      name === 'flare' ? provider : name === 'compaction' ? { setCompactionThreshold: true } : undefined
    ))
    expect(nonCallableEngine.flareCompactionThreshold).toBe(false)
    // The verb sits beside the other Flare set verbs and never on a bare/stock profile.
    expect(advertisedMethods({ flare: true, flareCompactionThreshold: true }))
      .not.toContain('flare/interrupt-tool')
    expect(advertisedMethods({})).not.toContain('flare/set-compaction-threshold')
  })

  it('gates flare/interrupt-tool on the provider interruptActiveTool hook beside the flare service', () => {
    expect(advertisedMethods({ flare: true })).not.toContain('flare/interrupt-tool')
    expect(advertisedMethods({ flareInterruptTool: true })).not.toContain('flare/interrupt-tool')
    expect(advertisedMethods({ flare: true, flareInterruptTool: true })).toContain('flare/interrupt-tool')
    const withHook = probeServiceAvailability(name => (name === 'flare' ? { interruptActiveTool() {} } : undefined))
    expect(withHook.flareInterruptTool).toBe(true)
    expect(advertisedMethods(withHook)).toContain('flare/interrupt-tool')
    const withoutHook = probeServiceAvailability(name => (name === 'flare' ? { runBtw() {} } : undefined))
    expect(withoutHook.flareInterruptTool).toBe(false)
    expect(advertisedMethods(withoutHook)).not.toContain('flare/interrupt-tool')
    const providerOnly = advertisedMethods({ flare: true, flareBtw: true, flareBtwCancel: true })
    expect(providerOnly).not.toContain('flare/interrupt-tool')
    const agentMounted = advertisedMethods({ flare: true, flareInterruptTool: true, flareAnswerFormat: true })
    expect(agentMounted.indexOf('flare/interrupt-tool')).toBe(agentMounted.indexOf('flare/discover-servers') + 1)
    expect(agentMounted.indexOf('flare/interrupt-tool')).toBeLessThan(agentMounted.indexOf('flare/set-answer-format'))
  })

  it('the bridge plugin advertises from the probed service availability (S08)', () => {
    // The production advertisement in `initialize` must come from the pure probe, so the
    // per-verb flags are what a real provider-only Flare profile is judged by.
    const source = readFileSync(new URL('../src/bridge/plugin.ts', import.meta.url), 'utf8')
    expect(source).toContain('probeServiceAvailability(')
    const body = /private serviceAvailability\(\): BridgeServiceAvailability \{([\s\S]*?)\n {2}\}/.exec(source)
    expect(body?.[1]).toBeDefined()
    expect(body?.[1]).toContain('probeServiceAvailability(')
    // The old inline `flare !== undefined`-only probe is gone: nothing in the plugin reads
    // the flare service as a bare presence check for the verbs.
    expect(body?.[1]).not.toContain('flare !== undefined')
  })

  it('advertises session/context unconditionally and in declaration order', () => {
    for (const availability of [
      {},
      { sessionData: true },
      { flare: true },
      { skills: false, mcpManager: false },
    ] as BridgeServiceAvailability[]) {
      expect(advertisedMethods(availability), JSON.stringify(availability)).toContain('session/context')
    }
    const ordered = advertisedMethods({
      sessionData: true, agents: true, skills: true, mcpManager: true, flare: true,
    })
    expect(ordered.indexOf('session/context')).toBe(ordered.indexOf('session/history') + 1)
    expect(ordered.indexOf('session/context')).toBeLessThan(ordered.indexOf('session/fork'))
    expect(ordered.indexOf('dst/skills')).toBe(ordered.indexOf('dst/btw-cancel') + 1)
    expect(ordered.indexOf('dst/mcp')).toBe(ordered.indexOf('dst/skills') + 1)
    expect(ordered.indexOf('dst/mcp')).toBeLessThan(ordered.indexOf('flare/allow-session'))
  })

  it('gates dst/skills and dst/mcp on the usable skills and MCP services', () => {
    // Pure capability table: each verb needs its own service, never its sibling.
    const skillsOnly = advertisedMethods({ skills: true })
    expect(skillsOnly).toContain('dst/skills')
    expect(skillsOnly).not.toContain('dst/mcp')
    const mcpOnly = advertisedMethods({ mcpManager: true })
    expect(mcpOnly).toContain('dst/mcp')
    expect(mcpOnly).not.toContain('dst/skills')
    // Either MCP surface is enough: a dsh-base profile mounts mcpResources (and direct
    // dsh-mcp-client rows) even without the optional manager.
    const resourcesOnly = advertisedMethods({ mcpResources: true })
    expect(resourcesOnly).toContain('dst/mcp')
    expect(resourcesOnly).not.toContain('dst/skills')
    expect(advertisedMethods({ mcpManager: true, mcpResources: true }).filter(method => method === 'dst/mcp')).toEqual(['dst/mcp'])
    // A flag without a mounted service cannot advertise either verb.
    expect(advertisedMethods({})).not.toContain('dst/skills')
    expect(advertisedMethods({})).not.toContain('dst/mcp')
    expect(advertisedMethods({ flare: true })).not.toContain('dst/skills')
    expect(advertisedMethods({ flare: true })).not.toContain('dst/mcp')
    // Probe: `skills` is usable with list or snapshot; `mcpManager` with list; `mcpResources`
    // by presence (the base bundle service has no public server-list method).
    const lookup = (services: Record<string, unknown>) =>
      (name: string): unknown => services[name]
    expect(probeServiceAvailability(lookup({ skills: { list() {} } }))).toMatchObject({
      skills: true, mcpManager: false,
    })
    expect(probeServiceAvailability(lookup({ skills: { snapshot() {} } })).skills).toBe(true)
    expect(probeServiceAvailability(lookup({ skills: { list: 'yes', snapshot: 1 } })).skills).toBe(false)
    expect(probeServiceAvailability(lookup({ mcpManager: { list() {} } }))).toMatchObject({
      skills: false, mcpManager: true, mcpResources: false,
    })
    expect(probeServiceAvailability(lookup({ mcpManager: { list: 'yes' } })).mcpManager).toBe(false)
    const resourcesProbe = probeServiceAvailability(lookup({ mcpResources: {} }))
    expect(resourcesProbe).toMatchObject({ mcpManager: false, mcpResources: true })
    expect(advertisedMethods(resourcesProbe)).toContain('dst/mcp')
    expect(probeServiceAvailability(lookup({ mcpResources: false })).mcpResources).toBe(false)
    const absent = probeServiceAvailability(() => undefined)
    expect(absent.skills).toBe(false)
    expect(absent.mcpManager).toBe(false)
    expect(absent.mcpResources).toBe(false)
    expect(advertisedMethods(absent)).not.toContain('dst/skills')
    expect(advertisedMethods(absent)).not.toContain('dst/mcp')
    // Probed services feed the advertised verbs directly.
    const probed = probeServiceAvailability(lookup({
      skills: { list() {} },
      mcpManager: { list() {} },
      flare: { allowSession() {} },
    }))
    expect(advertisedMethods(probed)).toEqual(expect.arrayContaining(['dst/skills', 'dst/mcp']))
    expect(advertisedMethods(probed)).not.toContain('dst/btw')
    // Flare with no MCP surface stays clean.
    expect(advertisedMethods({ flare: true })).not.toContain('dst/mcp')
  })

  it('gates session/rename on the sessionTitle service rename method', () => {
    expect(advertisedMethods({})).not.toContain('session/rename')
    expect(advertisedMethods({ sessionData: true })).not.toContain('session/rename')
    expect(advertisedMethods({ sessionTitle: true })).toContain('session/rename')
    const withRename = probeServiceAvailability(name => (name === 'sessionTitle' ? { rename() {} } : undefined))
    expect(withRename.sessionTitle).toBe(true)
    expect(advertisedMethods(withRename)).toContain('session/rename')
    const withoutRename = probeServiceAvailability(name => (name === 'sessionTitle' ? { rename: 'yes' } : undefined))
    expect(withoutRename.sessionTitle).toBe(false)
    expect(advertisedMethods(withoutRename)).not.toContain('session/rename')
    const ordered = advertisedMethods({
      sessionData: true, agents: true, skills: true, mcpManager: true, sessionTitle: true, flare: true,
    })
    expect(ordered.indexOf('session/rename')).toBe(ordered.indexOf('session/context') + 1)
    expect(ordered.indexOf('session/rename')).toBeLessThan(ordered.indexOf('session/fork'))
    // The plugin handler uses the real service and flushes through the session store.
    const source = readFileSync(new URL('../src/bridge/plugin.ts', import.meta.url), 'utf8')
    expect(source).toContain('case BRIDGE_METHODS.sessionRename: return await this.renameSession(params)')
    expect(source).toContain("sessionTitle: this.service('sessionTitle')")
    expect(source).toContain("sessions: this.service('sessions')")
    expect(source).toContain('renameSessionTitle(')
    expect(source).toContain('sessionDetailCache.delete(id)')
  })

  it('gates session/search on the mounted and enabled sessionSearch service', () => {
    // The verb is served by `ctx.sessionSearch` (the 0.4.0-rc.1 SQLite provider mounted in
    // dsh-base); a profile without it (0.3.x, Flare without the row) advertises nothing.
    expect(advertisedMethods({})).not.toContain('session/search')
    expect(advertisedMethods({ sessionSearch: false })).not.toContain('session/search')
    const methods = advertisedMethods({ sessionSearch: true })
    expect(methods).toContain('session/search')
    expect(methods.filter(method => !ALWAYS_AVAILABLE.includes(method))).toEqual(['session/search'])
    expect(methods).toHaveLength(ALWAYS_AVAILABLE.length + 1)
    expect(advertisedNotifications({ sessionSearch: true })).toEqual(['dsh-tui/stream'])
    // Declaration order keeps session/search beside session/fork, before llm/catalog.
    expect(methods.indexOf('session/search')).toBeLessThan(methods.indexOf('llm/catalog'))
    const besideFork = advertisedMethods({ sessionData: true, sessionSearch: true })
    expect(besideFork.indexOf('session/search')).toBe(besideFork.indexOf('session/fork') + 1)
    // No other service flag advertises it on its own.
    expect(advertisedMethods({ sessionData: true })).not.toContain('session/search')

    const lookup = (services: Record<string, unknown>) =>
      (name: string): unknown => services[name]
    // Required unary search function; optional synchronous capabilities() must say enabled.
    expect(probeServiceAvailability(lookup({ sessionSearch: { search() {} } })).sessionSearch).toBe(true)
    expect(probeServiceAvailability(lookup({
      sessionSearch: { search() {}, capabilities: () => ({ enabled: true }) },
    })).sessionSearch).toBe(true)
    expect(probeServiceAvailability(lookup({
      sessionSearch: { search() {}, capabilities: () => ({ enabled: false }) },
    })).sessionSearch).toBe(false)
    expect(probeServiceAvailability(lookup({
      sessionSearch: { capabilities: () => ({ enabled: true }) },
    })).sessionSearch).toBe(false)
    expect(probeServiceAvailability(lookup({ sessionSearch: { search: 'yes' } })).sessionSearch).toBe(false)
    expect(probeServiceAvailability(lookup({
      sessionSearch: { search() {}, capabilities: () => { throw new Error('no binding') } },
    })).sessionSearch).toBe(false)
    expect(probeServiceAvailability(lookup({
      sessionSearch: { search() {}, capabilities: () => Promise.resolve({ enabled: true }) },
    })).sessionSearch).toBe(true)
    expect(probeServiceAvailability(lookup({ sessionSearch: { search() {}, capabilities: () => 42 } })).sessionSearch).toBe(false)
    const absent = probeServiceAvailability(() => undefined)
    expect(absent.sessionSearch).toBe(false)
    expect(advertisedMethods(absent)).not.toContain('session/search')

    const probed = probeServiceAvailability(lookup({
      sessionSearch: { search() {}, stream() {}, capabilities: () => ({ enabled: true, maxLimit: 100 }) },
    }))
    expect(probed.sessionSearch).toBe(true)
    expect(advertisedMethods(probed)).toContain('session/search')
    const source = readFileSync(new URL('../src/bridge/plugin.ts', import.meta.url), 'utf8')
    expect(source).toContain('case BRIDGE_METHODS.sessionSearch: return await this.searchWorkspaceSessions(params)')
    expect(source).toContain('searchSessionsRequest(sessionSearch')
  })

  it('gates session/delete on a deletion-capable persistence/workspace service', () => {
    expect(advertisedMethods({})).not.toContain('session/delete')
    expect(advertisedMethods({ sessionDelete: false })).not.toContain('session/delete')
    const methods = advertisedMethods({ sessionDelete: true })
    expect(methods).toContain('session/delete')
    expect(methods.filter(method => !ALWAYS_AVAILABLE.includes(method))).toEqual(['session/delete'])
    expect(methods).toHaveLength(ALWAYS_AVAILABLE.length + 1)
    expect(advertisedNotifications({ sessionDelete: true })).toEqual(['dsh-tui/stream'])
    const ordered = advertisedMethods({ sessionSearch: true, sessionDelete: true })
    expect(ordered.indexOf('session/delete')).toBe(ordered.indexOf('session/search') + 1)
    expect(methods.indexOf('session/delete')).toBeLessThan(methods.indexOf('llm/catalog'))
    expect(advertisedMethods({ sessionFork: true } as unknown as BridgeServiceAvailability)).not.toContain('session/delete')

    const lookup = (services: Record<string, unknown>) =>
      (name: string): unknown => services[name]
    const persistence = (options: { delete?: unknown; reserved?: boolean } = {}) => ({
      ...(options.reserved === false ? {} : { reserveDeletion() {} }),
      capabilities: () => ({ delete: options.delete ?? true }),
    })
    // JSONL-style persistence: capabilities().delete true + reserveDeletion.
    expect(probeServiceAvailability(lookup({ sessionPersistence: persistence() })).sessionDelete).toBe(true)
    // SQLite-style persistence: capabilities().delete false even with reserveDeletion.
    expect(probeServiceAvailability(lookup({ sessionPersistence: persistence({ delete: false }) })).sessionDelete).toBe(false)
    // Capability true but no callable deletion function.
    expect(probeServiceAvailability(lookup({ sessionPersistence: persistence({ reserved: false }) })).sessionDelete).toBe(false)
    // Workspace registry on top of a deletion-capable persistence.
    expect(probeServiceAvailability(lookup({
      sessionPersistence: persistence(),
      workspaceRegistry: { deleteSession() {} },
    })).sessionDelete).toBe(true)
    // Workspace registry on SQLite persistence still cannot delete.
    expect(probeServiceAvailability(lookup({
      sessionPersistence: persistence({ delete: false }),
      workspaceRegistry: { deleteSession() {} },
    })).sessionDelete).toBe(false)
    // Workspace registry alone (workspace layer fake) or reserveDeletion alone still probes.
    expect(probeServiceAvailability(lookup({ workspaceRegistry: { deleteSession() {} } })).sessionDelete).toBe(true)
    expect(probeServiceAvailability(lookup({ workspaceRegistry: { deleteSession: 'yes' } })).sessionDelete).toBe(false)
    expect(probeServiceAvailability(lookup({ sessionPersistence: { reserveDeletion() {} } })).sessionDelete).toBe(true)
    // 0.3.x has neither API; a throwing probe or absent service stays unsupported.
    expect(probeServiceAvailability(lookup({ sessionPersistence: { list() {} }, workspaceRegistry: {} })).sessionDelete).toBe(false)
    expect(probeServiceAvailability(lookup({
      sessionPersistence: { capabilities: () => { throw new Error('no backend') }, reserveDeletion() {} },
    })).sessionDelete).toBe(false)
    expect(probeServiceAvailability(lookup({
      sessionPersistence: { capabilities: () => Promise.resolve({ delete: true }), reserveDeletion() {} },
    })).sessionDelete).toBe(true)
    const absent = probeServiceAvailability(() => undefined)
    expect(absent.sessionDelete).toBe(false)
    expect(advertisedMethods(absent)).not.toContain('session/delete')

    const probed = probeServiceAvailability(lookup({
      sessionPersistence: persistence(),
      workspaceRegistry: { deleteSession() {} },
    }))
    expect(advertisedMethods(probed)).toContain('session/delete')
    const source = readFileSync(new URL('../src/bridge/plugin.ts', import.meta.url), 'utf8')
    expect(source).toContain('case BRIDGE_METHODS.sessionDelete: return await this.deleteStoredSession(params)')
    expect(source).toContain("sessionPersistence: this.service('sessionPersistence')")
    expect(source).toContain("workspaceRegistry: this.service('workspaceRegistry')")
  })

  it('gates dst/subagent-cancel, dst/subagents, dst/subagent-transcript, dst/subagent-steer, dst/jobs and dst/job-kill on their exact service functions', () => {
    const lookup = (services: Record<string, unknown>) =>
      (name: string): unknown => services[name]
    const NEW_VERBS = [
      'dst/subagent-cancel', 'dst/subagents', 'dst/subagent-transcript', 'dst/subagent-steer',
      'dst/jobs', 'dst/job-kill',
    ]
    expect(advertisedMethods()).not.toEqual(expect.arrayContaining(NEW_VERBS))
    expect(advertisedMethods({})).not.toEqual(expect.arrayContaining(NEW_VERBS))

    // `subagents` alone still gates only the progress channel; `interrupt` adds the cancel verb.
    const plainSubagents = probeServiceAvailability(lookup({ subagents: {} }))
    expect(plainSubagents).toMatchObject({
      subagents: true, subagentList: false, subagentTranscript: false, subagentSteer: false,
      subagentCancel: false,
      jobs: false, jobKill: false,
    })
    expect(advertisedMethods(plainSubagents)).not.toContain('dst/subagent-cancel')
    expect(advertisedMethods(plainSubagents)).not.toContain('dst/subagents')
    // `listDescendants` adds only the snapshot verb, never interrupt.
    const listed = probeServiceAvailability(lookup({ subagents: { listDescendants() {} } }))
    expect(listed).toMatchObject({
      subagents: true, subagentList: true, subagentTranscript: false, subagentSteer: false,
      subagentCancel: false,
    })
    expect(advertisedMethods(listed).filter(method => !ALWAYS_AVAILABLE.includes(method)))
      .toEqual(['dst/subagents'])
    expect(advertisedMethods(listed)).not.toContain('dst/subagent-cancel')
    expect(advertisedMethods(listed)).not.toContain('dst/subagent-transcript')
    expect(advertisedMethods(listed)).not.toContain('dst/subagent-steer')
    expect(probeServiceAvailability(lookup({ subagents: { listDescendants: 'nope' } })).subagentList).toBe(false)
    // The transcript verb needs both listDescendants and one readable session source.
    const readableSessions = probeServiceAvailability(lookup({
      subagents: { listDescendants() {} },
      sessions: { get() {} },
    }))
    expect(readableSessions).toMatchObject({
      subagents: true, subagentList: true, subagentTranscript: true, subagentSteer: false,
      subagentCancel: false,
    })
    expect(advertisedMethods(readableSessions).filter(method => !ALWAYS_AVAILABLE.includes(method)))
      .toEqual(['dst/subagents', 'dst/subagent-transcript'])
    expect(probeServiceAvailability(lookup({
      subagents: { listDescendants() {} }, sessionQuery: { observeSession() {} },
    })).subagentTranscript).toBe(true)
    expect(probeServiceAvailability(lookup({
      subagents: { listDescendants() {} }, sessionPersistence: { open() {} },
    })).subagentTranscript).toBe(true)
    expect(probeServiceAvailability(lookup({
      subagents: {}, sessions: { get() {} },
    })).subagentTranscript).toBe(false)
    expect(probeServiceAvailability(lookup({
      subagents: { listDescendants() {} }, sessions: { get: 'nope' },
      sessionQuery: { observeSession: 'nope' }, sessionPersistence: { open: 'nope' },
    })).subagentTranscript).toBe(false)
    // The steer verb needs listDescendants plus one message-sending function, never a version.
    const steerPrompt = probeServiceAvailability(lookup({
      subagents: { listDescendants() {}, prompt() {} },
    }))
    expect(steerPrompt).toMatchObject({
      subagents: true, subagentList: true, subagentTranscript: false, subagentSteer: true,
      subagentCancel: false,
    })
    expect(advertisedMethods(steerPrompt).filter(method => !ALWAYS_AVAILABLE.includes(method)))
      .toEqual(['dst/subagents', 'dst/subagent-steer'])
    expect(probeServiceAvailability(lookup({
      subagents: { listDescendants() {}, sendMessage() {} },
    })).subagentSteer).toBe(true)
    expect(probeServiceAvailability(lookup({
      subagents: { prompt() {} }, sessions: { get() {} },
    }))).toMatchObject({ subagentSteer: false, subagentTranscript: false })
    expect(probeServiceAvailability(lookup({
      subagents: { sendMessage() {} },
    })).subagentSteer).toBe(false)
    expect(probeServiceAvailability(lookup({
      subagents: { listDescendants() {} },
    })).subagentSteer).toBe(false)
    expect(probeServiceAvailability(lookup({
      subagents: { listDescendants() {}, prompt: 'nope', sendMessage: 'nope' },
    })).subagentSteer).toBe(false)
    const interruptible = probeServiceAvailability(lookup({ subagents: { interrupt() {} } }))
    expect(interruptible).toMatchObject({
      subagents: true, subagentList: false, subagentTranscript: false, subagentSteer: false,
      subagentCancel: true,
      jobs: false, jobKill: false,
    })
    const interruptMethods = advertisedMethods(interruptible)
    expect(interruptMethods).toContain('dst/subagent-cancel')
    expect(interruptMethods.filter(method => !ALWAYS_AVAILABLE.includes(method))).toEqual(['dst/subagent-cancel'])
    expect(probeServiceAvailability(lookup({ subagents: { interrupt: 'nope' } })).subagentCancel).toBe(false)

    // `list` and `kill` are probed independently on the job registry.
    const listOnly = probeServiceAvailability(lookup({ jobs: { list() {} } }))
    expect(listOnly).toMatchObject({ jobs: true, jobKill: false, subagentCancel: false })
    expect(advertisedMethods(listOnly)).toContain('dst/jobs')
    expect(advertisedMethods(listOnly)).not.toContain('dst/job-kill')
    const killOnly = probeServiceAvailability(lookup({ jobs: { kill() {} } }))
    expect(killOnly).toMatchObject({ jobs: false, jobKill: true })
    expect(advertisedMethods(killOnly)).toContain('dst/job-kill')
    expect(advertisedMethods(killOnly)).not.toContain('dst/jobs')
    expect(probeServiceAvailability(lookup({ jobs: { list: 'yes', kill: 'yes' } }))).toMatchObject({
      jobs: false, jobKill: false,
    })
    const bothJobs = probeServiceAvailability(lookup({ jobs: { list() {}, kill() {} } }))
    expect(bothJobs).toMatchObject({ jobs: true, jobKill: true })
    expect(advertisedMethods(bothJobs).filter(method => !ALWAYS_AVAILABLE.includes(method)))
      .toEqual(['dst/jobs', 'dst/job-kill'])

    // Each pure flag unlocks only its own verb, never its sibling.
    expect(advertisedMethods({ subagentList: true }).filter(method => !ALWAYS_AVAILABLE.includes(method)))
      .toEqual(['dst/subagents'])
    expect(advertisedMethods({ subagentTranscript: true }).filter(method => !ALWAYS_AVAILABLE.includes(method)))
      .toEqual(['dst/subagent-transcript'])
    expect(advertisedMethods({ subagentSteer: true }).filter(method => !ALWAYS_AVAILABLE.includes(method)))
      .toEqual(['dst/subagent-steer'])
    expect(advertisedMethods({ subagentCancel: true }).filter(method => !ALWAYS_AVAILABLE.includes(method)))
      .toEqual(['dst/subagent-cancel'])
    expect(advertisedMethods({ jobs: true }).filter(method => !ALWAYS_AVAILABLE.includes(method)))
      .toEqual(['dst/jobs'])
    expect(advertisedMethods({ jobKill: true }).filter(method => !ALWAYS_AVAILABLE.includes(method)))
      .toEqual(['dst/job-kill'])
    expect(advertisedMethods({ subagentCancel: true, flare: true }))
      .not.toContain('dst/jobs')
    expect(advertisedMethods({ jobs: true })).not.toContain('dst/job-kill')

    // Declaration order: after dst/mcp, before the Flare surface.
    const ordered = advertisedMethods({
      skills: true, mcpManager: true, subagentList: true, subagentTranscript: true, subagentSteer: true,
      subagentCancel: true, jobs: true, jobKill: true, flare: true,
    })
    expect(ordered.indexOf('dst/subagent-cancel')).toBe(ordered.indexOf('dst/mcp') + 1)
    expect(ordered.indexOf('dst/subagents')).toBe(ordered.indexOf('dst/subagent-cancel') + 1)
    expect(ordered.indexOf('dst/subagent-transcript')).toBe(ordered.indexOf('dst/subagents') + 1)
    expect(ordered.indexOf('dst/subagent-steer')).toBe(ordered.indexOf('dst/subagent-transcript') + 1)
    expect(ordered.indexOf('dst/jobs')).toBe(ordered.indexOf('dst/subagent-steer') + 1)
    expect(ordered.indexOf('dst/job-kill')).toBe(ordered.indexOf('dst/jobs') + 1)
    expect(ordered.indexOf('dst/job-kill')).toBeLessThan(ordered.indexOf('flare/allow-session'))

    // Flare, bare and stock surfaces never advertise the DST-only control verbs.
    const flareOnly = probeServiceAvailability(lookup({
      flare: { allowSession() {}, runBtw() {}, cancelBtw() {}, interruptActiveTool() {}, setAnswerFormat() {} },
    }))
    expect(flareOnly).toMatchObject({
      subagentList: false, subagentTranscript: false, subagentSteer: false, subagentCancel: false,
      jobs: false, jobKill: false,
    })
    expect(advertisedMethods(flareOnly)).not.toEqual(expect.arrayContaining(NEW_VERBS))
    const bare = probeServiceAvailability(() => undefined)
    expect(bare).toMatchObject({
      subagentList: false, subagentTranscript: false, subagentSteer: false, subagentCancel: false,
      jobs: false, jobKill: false,
    })
    expect(advertisedMethods(bare)).not.toEqual(expect.arrayContaining(NEW_VERBS))
    expect(bridgeCapabilities({
      sessionData: true, permissionPresets: true, agentPresets: true,
      flare: true, flareBtw: true, flareBtwCancel: true, flareInterruptTool: true, flareAnswerFormat: true,
    }).methods).not.toEqual(expect.arrayContaining(NEW_VERBS))

    const dstSource = readFileSync(new URL('../src/bridge/dst.ts', import.meta.url), 'utf8')
    for (const verb of NEW_VERBS) expect(dstSource).toContain(verb)
    expect(dstSource).toContain('case BRIDGE_METHODS.dstSubagentCancel: return await cancelDstSubagent(host, params)')
    expect(dstSource).toContain('case BRIDGE_METHODS.dstSubagents: return await listDstSubagents(host, params)')
    expect(dstSource).toContain('case BRIDGE_METHODS.dstSubagentTranscript: return await readDstSubagentTranscript(host, params)')
    expect(dstSource).toContain('case BRIDGE_METHODS.dstSubagentSteer: return await steerDstSubagent(host, params)')
    expect(dstSource).toContain('case BRIDGE_METHODS.dstJobs: return await listDstJobs(host, params)')
    expect(dstSource).toContain('case BRIDGE_METHODS.dstJobKill: return await killDstJob(host, params)')
  })
})
