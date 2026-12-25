/**
 * Flare `/servers`: browse the endpoints mDNS advertises plus the ones the user saved
 * and the one in use, and switch the live Flare endpoint without restarting the TUI.
 *
 * Everything here rides the profile seams: the bridge verbs (`flare/discover-servers`,
 * `flare/set-endpoint`) through `ProfileNotificationHost.request`, the server list
 * through `ProfileController.openPicker`, and the footer hint through
 * `ProfileController.flash`. Saved endpoints live in the profile-agnostic preferences
 * file (`src/state/preferences.ts`), so `/theme` or `/config` saves never wipe them.
 */
import {
  loadPreferences, updatePreferences,
  type LastServerSelection, type SavedServer, type SavePreferencesResult,
} from '../../state/preferences.js'
import type { ApprovalChoice, ProfileController, ProfileNotificationHost, ProfilePickerSpec } from '../types.js'

/** The bridge verbs `/servers` needs; without both, the profile cannot discover or switch. */
const SERVER_VERBS = ['flare/discover-servers', 'flare/set-endpoint'] as const

/** Picker row value that re-runs discovery instead of selecting an endpoint. */
const RESCAN_VALUE = '__rescan__'

/** Row values of the confirm-before-sending-credentials prompt. */
const CONFIRM_SWITCH_VALUE = '__confirm_switch__'
const CANCEL_SWITCH_VALUE = '__cancel_switch__'

/**
 * The endpoint each profile was configured with (`llm-flare.baseURL`), remembered from the
 * last `flare/discover-servers` reply — the only place the bridge reports it. Remembering
 * it lets a direct `/servers <configuredUrl>` skip the credential-sending confirmation
 * exactly the way picking the same server from the picker does.
 *
 * Keyed by the controller's `profileHost`, NOT by the `ProfileController` object: the TUI
 * builds a fresh controller view for every slash command it dispatches, so a WeakMap keyed
 * on that wrapper never matched between a `/servers` discovery and a later
 * `/servers <url>`. `profileHost` is the one object the controller owns for its lifetime
 * (and each test's host is its own object), so nothing leaks between sessions or tests.
 */
const configuredEndpointByHost = new WeakMap<object, string>()

/**
 * Monotonic switch generation per controller host: every `switchFlareEndpoint` call takes
 * the next number, and only the newest generation may paint state. Two switches in flight at
 * once (a fast `/servers <b>` after a slow `/servers <a>`) therefore settle in the order the
 * user asked for, never in the order the bridge happened to answer: a stale completion is
 * dropped instead of overwriting the newer endpoint's context window, route model or
 * `session/set-config`. Keyed like {@link configuredEndpointByHost} so each host (and each
 * test's host) is its own counter.
 */
const switchGenerationByHost = new WeakMap<object, number>()

/** Take the next switch generation for this host. */
function nextSwitchGeneration(host: ProfileNotificationHost): number {
  const next = (switchGenerationByHost.get(host) ?? 0) + 1
  switchGenerationByHost.set(host, next)
  return next
}

/** The newest switch generation taken for this host. */
function currentSwitchGeneration(host: ProfileNotificationHost): number {
  return switchGenerationByHost.get(host) ?? 0
}

/** The configured endpoint remembered for this controller's host, if discovery reported one. */
function rememberedConfiguredEndpoint(controller: ProfileController): string | undefined {
  return configuredEndpointByHost.get(controller.profileHost)
}

/** Remember which endpoint the profile was configured with for this controller's host. */
function rememberConfiguredEndpoint(controller: ProfileController, url: string): void {
  if (url.length === 0) return
  configuredEndpointByHost.set(controller.profileHost, url)
}

/** One ranked server as the bridge returns it (fields unknown until validated). */
interface DiscoveredServer {
  url?: unknown
  name?: unknown
  modelId?: unknown
  maxModelLen?: unknown
  supportsVision?: unknown
  reachable?: unknown
  current?: unknown
  source?: unknown
}

/** A validated server row for the picker. */
interface ServerRow {
  url: string
  name: string
  label: string
  detail: string
  current: boolean
  reachable: boolean
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** Control and bidi characters that can hide text or reorder what a picker row shows. */
const UNSAFE_DISPLAY = /[\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g

/** A display string safe for a picker row: control bytes and bidi overrides stripped. */
function sanitizeDisplay(text: string): string {
  return text.replace(UNSAFE_DISPLAY, '').trim()
}

/**
 * Canonical form of a server URL: parsed with `new URL` so the default port (`:80`/`:443`),
 * host casing and a trailing slash fold away — `http://gpu.lan:80/` and `http://gpu.lan`
 * name the same endpoint. A URL without a scheme (`10.0.0.5:8001`, `gpu.lan`) gets `http://`
 * first, exactly how discovery and switching parse it, so `rm 10.0.0.5:8001` matches the
 * saved `http://10.0.0.5:8001`. Unparseable input falls back to a plain trim.
 */
function canonicalUrl(raw: string): string {
  const trimmed = raw.trim()
  if (trimmed.length === 0) return ''
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `http://${trimmed}`
  try {
    const url = new URL(withScheme)
    const path = url.pathname.replace(/\/+$/, '')
    return `${url.protocol}//${url.host}${path}`
  } catch {
    return trimmed.replace(/\/+$/, '')
  }
}

/** Matching key for a URL: canonical form, so default ports and slashes are not a difference. */
function matchKey(url: string): string {
  return canonicalUrl(url)
}

/** Loopback hosts: a cleartext `http://` URL is only acceptable when it stays on the machine. */
function isLoopbackHost(hostname: string): boolean {
  const lowered = hostname.toLowerCase()
  return lowered === 'localhost' || lowered === '::1' || lowered === '[::1]' || lowered.startsWith('127.')
}

/** Whether the URL talks cleartext HTTP to a host other than loopback (never the API key's friend). */
function isCleartextRemote(url: string): boolean {
  try {
    const parsed = new URL(url)
    return parsed.protocol === 'http:' && !isLoopbackHost(parsed.hostname)
  } catch {
    return false
  }
}

/** Both `/servers` verbs must be advertised by the attached bridge. */
function hasServerVerbs(host: ProfileNotificationHost): boolean {
  const methods = host.state.bridgeMethods
  return SERVER_VERBS.every(method => methods.includes(method))
}

/** Saved endpoints as the preferences file holds them. */
function savedServers(): SavedServer[] {
  try {
    return loadPreferences().prefs.servers ?? []
  } catch {
    return []
  }
}

/** `128K` / `1M` — a context window short enough for a picker detail column. */
function formatContext(tokens: number): string {
  if (!Number.isFinite(tokens) || tokens <= 0) return ''
  if (tokens >= 1_000_000) {
    const millions = tokens / 1_000_000
    const text = Number.isInteger(millions) ? String(millions) : millions.toFixed(1).replace(/\.0$/, '')
    return `${text}M`
  }
  if (tokens >= 1000) return `${Math.round(tokens / 1024)}K`
  return String(Math.round(tokens))
}

/** How the candidate was found, spelled the way the row shows it. */
function sourceLabel(source: unknown): string {
  if (source === 'mdns') return 'mDNS'
  if (source === 'saved') return 'saved'
  if (source === 'current') return 'current'
  return ''
}

/** Validate one returned server and build its picker label/detail. */
function toServerRow(raw: DiscoveredServer): ServerRow | undefined {
  const rawUrl = typeof raw.url === 'string' ? raw.url.trim() : ''
  const url = canonicalUrl(rawUrl)
  if (url.length === 0) return undefined
  // Names come from the LAN (or a preferences file a stranger could have edited): controls
  // and bidi overrides are stripped before anything reaches the picker.
  const name = sanitizeDisplay(typeof raw.name === 'string' ? raw.name : '')
  const reachable = raw.reachable === true
  const current = raw.current === true
  const source = sourceLabel(raw.source)
  // The URL is the row's identity and therefore its label: a responder cannot spoof the
  // active server by calling itself `localhost` or prefixing a marker into its name.
  const label = url
  const parts: string[] = []
  if (current) parts.push('current')
  // The cleartext warning leads the detail (right after `current`): a long server name can
  // never push it off the end of the row where the picker's width clamp would hide it.
  if (isCleartextRemote(url)) parts.push('⚠ cleartext http')
  if (name.length > 0) parts.push(name)
  if (reachable) {
    const modelId = typeof raw.modelId === 'string' && raw.modelId.length > 0 ? raw.modelId : 'flare'
    parts.push(modelId)
    const context = formatContext(typeof raw.maxModelLen === 'number' ? raw.maxModelLen : Number(raw.maxModelLen))
    if (context.length > 0) parts.push(context)
    if (raw.supportsVision === true) parts.push('vision')
  } else {
    parts.push('offline')
  }
  if (source.length > 0 && !(current && source === 'current')) parts.push(source)
  return { url, name, label, detail: parts.join(' · '), current, reachable }
}

/** The validated rows plus the rescan row, as the picker consumes them. */
function pickerRows(servers: ServerRow[]): ApprovalChoice[] {
  return [
    ...servers.map(server => ({ label: server.label, detail: server.detail, value: server.url })),
    { label: '↻ Rescan', detail: 'Re-run mDNS discovery and probe saved endpoints', value: RESCAN_VALUE },
  ]
}

/** Insert or update one saved endpoint, deduplicated by URL and keeping the file's order. */
function upsertSavedServer(existing: readonly SavedServer[], entry: SavedServer): SavedServer[] {
  const key = matchKey(entry.url)
  const storedUrl = key.length > 0 ? key : entry.url
  const next: SavedServer[] = []
  let replaced = false
  for (const server of existing) {
    if (matchKey(server.url) !== key) {
      next.push(server)
      continue
    }
    if (replaced) continue
    replaced = true
    const name = entry.name ?? server.name
    next.push(name === undefined ? { url: storedUrl } : { url: storedUrl, name })
  }
  if (!replaced) next.push(entry.name === undefined ? { url: storedUrl } : { url: storedUrl, name: entry.name })
  return next
}

/**
 * Record the endpoint in use: the URL joins the saved list (deduplicated) and becomes
 * `lastServer` with its label and model. Never throws — the switch already happened,
 * so a preferences write failure only warns.
 */
function persistSelection(url: string, name: string | undefined, modelId: string): SavePreferencesResult {
  const saved = savedServers()
  const canonical = canonicalUrl(url)
  const stored = canonical.length > 0 ? canonical : url
  const cleanName = name === undefined ? undefined : sanitizeDisplay(name)
  const entry: SavedServer = cleanName !== undefined && cleanName.length > 0 ? { url: stored, name: cleanName } : { url: stored }
  const lastServer: LastServerSelection = {
    url: stored,
    ...(cleanName !== undefined && cleanName.length > 0 ? { name: cleanName } : {}),
    ...(modelId.length > 0 ? { model: modelId } : {}),
  }
  try {
    return updatePreferences({ servers: upsertSavedServer(saved, entry), lastServer })
  } catch (error) {
    return { ok: false, error: errorMessage(error) }
  }
}

/** A `/servers` switch the bridge committed, as the TUI needs it to paint the new endpoint. */
interface CommittedSwitch {
  url: string
  name?: string
  modelId: string
  servedNames: string[]
  /**
   * Whether the reply carried a `maxModelLen` field at all. A reported `0` (or an
   * unparseable value) means "no window reported" and clears a stale context window; an
   * absent field leaves the window alone.
   */
  windowReported?: boolean
  maxModelLen?: number
}

/**
 * Per-host `/servers` reconciliation state: whether the newest switch attempt failed, and the
 * last endpoint the bridge committed without the TUI painting it (a switch superseded before
 * its answer arrived).
 *
 * When the newest switch fails, the bridge may already be on that committed endpoint — the
 * live `flare/set-endpoint` probe of the older switch can commit just before the newer one
 * starts. Painting it is what keeps the UI (route model, context window, `lastServer`) and
 * the live endpoint from disagreeing.
 */
interface SwitchReconcileState {
  /** True once the newest switch attempt failed, so nothing else will paint its result. */
  newestFailed: boolean
  /** The last committed-not-painted switch, if any. */
  unpainted?: CommittedSwitch
}

const switchReconcileByHost = new WeakMap<object, SwitchReconcileState>()

/** The reconciliation state for this host (each host and each test's host is its own). */
function reconcileStateFor(host: ProfileNotificationHost): SwitchReconcileState {
  const existing = switchReconcileByHost.get(host)
  if (existing !== undefined) return existing
  const created: SwitchReconcileState = { newestFailed: false }
  switchReconcileByHost.set(host, created)
  return created
}

/** Read what the bridge committed out of a `flare/set-endpoint` reply. */
function readCommittedSwitch(
  result: { url?: unknown; modelId?: unknown; servedNames?: unknown; maxModelLen?: unknown } | undefined,
  requestedUrl: string,
  name: string | undefined,
): CommittedSwitch {
  const url = typeof result?.url === 'string' && result.url.length > 0 ? result.url : requestedUrl
  const modelId = typeof result?.modelId === 'string' ? result.modelId : ''
  const servedNames = Array.isArray(result?.servedNames)
    ? result.servedNames.filter((entry): entry is string => typeof entry === 'string' && entry.length > 0)
    : []
  const windowReported = result !== null && typeof result === 'object' && 'maxModelLen' in result
  const rawWindow = result?.maxModelLen
  const maxModelLen = typeof rawWindow === 'number' && Number.isFinite(rawWindow) && rawWindow > 0
    ? Math.trunc(rawWindow)
    : undefined
  return {
    url,
    ...(name === undefined ? {} : { name }),
    modelId,
    servedNames,
    ...(windowReported ? { windowReported: true } : {}),
    ...(maxModelLen === undefined ? {} : { maxModelLen }),
  }
}

/**
 * Paint a committed `/servers` switch: the context window (Flare routes only — a session on
 * another provider keeps the window that provider reported), the route's model once
 * `session/set-config` accepts it (kept as-is when the session refuses), `lastServer`, and
 * the switch flash/notice.
 *
 * `stillLive` is checked before anything is written and again after `session/set-config`, so
 * a superseded or mid-session-switch paint never mutates the context window, calls
 * `session/set-config`, or overwrites a route a newer switch already painted. Returns false
 * when the guard fired.
 */
async function paintCommittedSwitch(
  controller: ProfileController,
  committed: CommittedSwitch,
  stillLive?: () => boolean,
): Promise<boolean> {
  const host = controller.profileHost
  // Nothing is written unless this paint is still the one the TUI is waiting for: a late
  // resync must not call `session/set-config` while a session switch is in progress (the
  // session moving mid-RPC would apply the config to the wrong one) nor paint a context
  // window or route over a newer switch that has already landed.
  if (stillLive !== undefined && !stillLive()) return false
  const currentRoute = host.state.route
  const flareRoute = currentRoute.provider === 'flare'
  if (flareRoute && committed.windowReported === true) {
    // A reported `0` means the server named no window: the stale one is cleared.
    host.set({ contextWindow: committed.maxModelLen })
  }
  const { modelId, servedNames } = committed
  const shouldSwitchModel = modelId.length > 0
    && flareRoute
    && currentRoute.model !== modelId
    && (servedNames.length === 0 || !servedNames.includes(currentRoute.model))
  if (shouldSwitchModel) {
    if (host.state.bridgeMethods.includes('session/set-config')) {
      let switched = false
      try {
        await host.request('session/set-config', {
          sessionId: host.state.sessionId,
          provider: currentRoute.provider,
          model: modelId,
        })
        switched = true
      } catch {
        /* the endpoint switched but the session could not take the new model: keep the
           route the user was on rather than claiming a model the session never selected */
      }
      if (stillLive !== undefined && !stillLive()) return false
      // The route model is painted only once the session accepted it.
      if (switched) host.set({ route: { ...host.state.route, model: modelId } })
    } else {
      // No `session/set-config` on this bridge: the endpoint switch is the only signal, so
      // the route follows the server's model directly.
      host.set({ route: { ...host.state.route, model: modelId } })
    }
  }
  const saved = persistSelection(committed.url, committed.name, modelId)
  const label = committed.name ?? committed.url
  const modelSuffix = modelId.length > 0 ? ` · ${modelId}` : ''
  controller.flash?.(`Switched Flare server to ${label}${modelSuffix}`, 4)
  host.addNotice(`Flare server: ${label}${modelSuffix}`, 'dim')
  if (saved?.ok !== true) {
    host.addNotice(`preferences not saved: ${saved?.error ?? 'unknown error'}`, 'warn')
  }
  return true
}

/**
 * Paint the endpoint the bridge committed while a newer switch was in flight, if any: the
 * UI catches up with the live endpoint so the route model, context window and `lastServer`
 * never describe a server the bridge has left.
 *
 * A resync is always late — it runs after the newest switch failed, or when a superseded
 * commit's answer arrives — so it paints under its own liveness guard: the switch generation
 * and session it starts in must still be current, no session switch may be in progress, and
 * `paintCommittedSwitch` re-checks the same guard after its `session/set-config` RPC. A
 * resync that is itself superseded (a newer switch has landed, or the session moved) paints
 * nothing and drops the record; one held back only by a session switch in progress keeps the
 * record, because the bridge is still on that endpoint.
 */
async function resyncCommittedSwitch(controller: ProfileController, reconcile: SwitchReconcileState): Promise<boolean> {
  const committed = reconcile.unpainted
  if (committed === undefined) return false
  reconcile.unpainted = undefined
  const host = controller.profileHost
  const generation = currentSwitchGeneration(host)
  const startSessionId = host.state.sessionId
  const stillLive = (): boolean => currentSwitchGeneration(host) === generation
    && !host.state.switching
    && host.state.sessionId === startSessionId
  if (!stillLive()) {
    // A session switch is transient — the bridge stays on the committed endpoint — so the
    // record is kept for the next switch outcome to paint. A newer switch or another
    // session owns the TUI state now: the stale record is dropped.
    if (host.state.sessionId === startSessionId && host.state.switching) reconcile.unpainted = committed
    return false
  }
  return await paintCommittedSwitch(controller, committed, stillLive)
}

/**
 * Switch the live Flare endpoint and remember it. The bridge probes the candidate
 * first, so a failed switch leaves the current server live and the saved list — and
 * `lastServer` — untouched.
 *
 * The switch generation travels with the request, so the bridge aborts a probe a newer
 * switch superseded and never commits it. If the newest switch fails while an older one
 * already committed (the bridge is on that endpoint), the UI re-syncs to it rather than
 * keeping a route that describes the server the bridge left.
 */
export async function switchFlareEndpoint(controller: ProfileController, url: string, name?: string): Promise<boolean> {
  const host = controller.profileHost
  // Switching endpoints mid-turn would strand an in-flight request on a server that is
  // being closed: refuse cleanly and let the turn finish first.
  if (host.state.inFlight || host.state.status === 'running') {
    host.addNotice('Cannot switch Flare server while a turn is running', 'warn')
    return false
  }
  const cleanName = typeof name === 'string' && sanitizeDisplay(name).length > 0 ? sanitizeDisplay(name) : undefined
  const generation = nextSwitchGeneration(host)
  const startSessionId = host.state.sessionId
  const reconcile = reconcileStateFor(host)
  // A newer switch is now in flight: its own outcome paints the UI (or re-syncs it).
  reconcile.newestFailed = false
  /**
   * Whether this switch is still the one the TUI is waiting for: the newest generation (no
   * later switch superseded it while the probe was in flight), no session switch in progress,
   * and the same session it started in — so a `/rewind` or `/resume` that landed while the
   * probe was running never gets a stale route painted over it.
   */
  const stillLive = (): boolean => currentSwitchGeneration(host) === generation
    && !host.state.switching
    && host.state.sessionId === startSessionId
  try {
    const result = await host.request('flare/set-endpoint', { url, sequence: generation }) as {
      url?: unknown
      modelId?: unknown
      servedNames?: unknown
      maxModelLen?: unknown
    }
    const committed = readCommittedSwitch(result, url, cleanName)
    // A newer switch was requested while this probe ran, or the session moved on: this
    // answer is stale, so it paints nothing — the live switch owns the TUI state. The bridge
    // may still have committed this endpoint, so it is remembered: if the newest switch
    // fails, the UI re-syncs to the endpoint the bridge actually kept.
    if (!stillLive()) {
      reconcile.unpainted = committed
      if (reconcile.newestFailed) await resyncCommittedSwitch(controller, reconcile)
      return false
    }
    reconcile.unpainted = undefined
    return await paintCommittedSwitch(controller, committed, stillLive)
  } catch (error) {
    // A superseded probe (aborted by a newer switch) is not a failure: the newer switch owns
    // the UI and paints, or re-syncs, whatever it commits. Reporting it would name an
    // endpoint the user has already moved past as broken.
    if (!stillLive()) return false
    reconcile.newestFailed = true
    host.addNotice(`server switch failed: ${errorMessage(error)}`, 'err')
    // The bridge may already be on an endpoint an older switch committed: paint it so the UI
    // never routes, or reports a context window, for a server the bridge has left.
    await resyncCommittedSwitch(controller, reconcile)
    return false
  }
}

/** `https` for an encrypted endpoint, `http` for everything else (cleartext). */
function schemeOf(url: string): 'https' | 'http' {
  try {
    return new URL(url).protocol === 'https:' ? 'https' : 'http'
  } catch {
    return 'http'
  }
}

/**
 * Whether switching to `url` would hand the configured Flare API key to a host the user
 * has not vetted: not the configured endpoint (`llm-flare.baseURL`) and not already saved
 * in preferences — an mDNS-advertised responder above all.
 */
export function needsSwitchConfirmation(url: string, configuredUrl?: string): boolean {
  const key = matchKey(url)
  if (key.length === 0) return false
  const configuredKey = configuredUrl === undefined ? '' : matchKey(configuredUrl)
  if (configuredKey.length > 0 && key === configuredKey) return false
  return !savedServers().some(server => matchKey(server.url) === key)
}

/**
 * Switch to `url`, asking for explicit confirmation first when the target is neither the
 * configured endpoint nor an already-saved server.
 *
 * `/servers` discovers and probes candidates WITHOUT credentials, but committing a switch
 * makes every later request carry `Authorization: Bearer <FLARE_API_KEY>` to the chosen
 * host. An mDNS responder (or a mistyped `/servers <url>`) is unvetted: the prompt names
 * the target, whether it is https:// or cleartext http://, and that the Flare API key will
 * be sent — Confirm proceeds, Cancel leaves the current endpoint untouched.
 */
export async function requestSwitchFlareEndpoint(
  controller: ProfileController,
  url: string,
  name?: string,
  options: { configuredUrl?: string } = {},
): Promise<boolean> {
  const host = controller.profileHost
  if (host.state.inFlight || host.state.status === 'running') {
    // The busy refusal comes before any confirmation prompt: no point vetting a switch that
    // cannot happen until the turn settles.
    return await switchFlareEndpoint(controller, url, name)
  }
  if (!needsSwitchConfirmation(url, options.configuredUrl)) {
    return await switchFlareEndpoint(controller, url, name)
  }
  if (typeof controller.openPicker !== 'function') {
    host.addNotice('switching to an unverified Flare server needs confirmation, but this TUI has no picker', 'warn')
    return false
  }
  const target = canonicalUrl(url)
  const scheme = schemeOf(target)
  const schemeDetail = scheme === 'https' ? 'Scheme: https:// (encrypted)' : 'Scheme: http:// (cleartext)'
  controller.openPicker({
    title: 'Send API key to this server?',
    subtitle: [
      `Target: ${target}`,
      schemeDetail,
      'Your Flare API key will be sent to this server.',
    ].join('\n'),
    // Cancel is row 0 — the picker's default selection — so a double-tapped Enter on an
    // mDNS row can never send the API key to an unvetted host by accident.
    rows: [
      { label: 'Cancel', value: CANCEL_SWITCH_VALUE },
      { label: `Confirm switch to ${target}`, value: CONFIRM_SWITCH_VALUE },
    ],
    filterable: false,
    onSelect: async (value: string) => {
      if (value !== CONFIRM_SWITCH_VALUE) {
        controller.flash?.('Server switch cancelled', 3)
        host.addNotice('Server switch cancelled', 'dim')
        return
      }
      await switchFlareEndpoint(controller, url, name)
    },
  })
  return false
}

/** `/servers rm <url>`: drop one saved endpoint (matching ignores a trailing slash). */
function removeSavedServer(controller: ProfileController, rawUrl: string): void {
  const host = controller.profileHost
  const target = matchKey(rawUrl)
  const existing = savedServers()
  const remaining = existing.filter(server => matchKey(server.url) !== target)
  if (remaining.length === existing.length) {
    host.addNotice(`no saved server matches ${rawUrl}`, 'warn')
    return
  }
  const result = updatePreferences({ servers: remaining })
  const label = existing.find(server => matchKey(server.url) === target)
  const shown = label === undefined
    ? rawUrl
    : (label.name !== undefined && sanitizeDisplay(label.name).length > 0 ? sanitizeDisplay(label.name) : canonicalUrl(label.url))
  if (result.ok !== true) {
    host.addNotice(`preferences not saved: ${result.error ?? 'unknown error'}`, 'warn')
    return
  }
  controller.flash?.(`Removed saved server ${shown}`, 3)
  host.addNotice(`Removed saved server ${shown}`, 'dim')
}

/**
 * `/servers` with no arguments: discover every endpoint, then open the picker.
 * Selecting an endpoint switches to it; selecting `↻ Rescan` discovers again and
 * re-opens the picker with the fresh list.
 */
export async function openServersPicker(controller: ProfileController): Promise<void> {
  const host = controller.profileHost
  if (typeof controller.openPicker !== 'function') {
    host.addNotice('the server picker is not available in this TUI', 'warn')
    return
  }
  await discoverAndOpen(controller)
}

async function discoverAndOpen(controller: ProfileController): Promise<void> {
  const host = controller.profileHost
  controller.flash?.('Scanning for Flare servers…', 3)
  let result: { currentUrl?: unknown; configuredBaseUrl?: unknown; servers?: unknown }
  try {
    result = await host.request('flare/discover-servers', { saved: savedServers() }) as {
      currentUrl?: unknown; configuredBaseUrl?: unknown; servers?: unknown
    }
  } catch (error) {
    host.addNotice(`server discovery failed: ${errorMessage(error)}`, 'err')
    return
  }
  // The endpoint the profile was configured with (`llm-flare.baseURL`): switching back to
  // it never needs the credential-sending confirmation. Remembered for this controller so
  // a later direct `/servers <configuredUrl>` is recognised as trusted too.
  const reportedConfigured = typeof result?.configuredBaseUrl === 'string' ? result.configuredBaseUrl.trim() : ''
  const configuredUrl = reportedConfigured.length > 0
    ? canonicalUrl(reportedConfigured)
    : (rememberedConfiguredEndpoint(controller) ?? '')
  rememberConfiguredEndpoint(controller, configuredUrl)
  const rawServers = Array.isArray(result?.servers) ? result.servers as DiscoveredServer[] : []
  const servers: ServerRow[] = []
  for (const raw of rawServers) {
    if (raw === null || typeof raw !== 'object') continue
    const row = toServerRow(raw)
    if (row !== undefined) servers.push(row)
  }
  const currentUrl = canonicalUrl(typeof result?.currentUrl === 'string' ? result.currentUrl : '')
  const byUrl = new Map(servers.map(server => [server.url, server]))
  const spec: ProfilePickerSpec = {
    title: 'Flare servers',
    ...(currentUrl.length > 0 ? { subtitle: `current: ${currentUrl}` } : {}),
    rows: pickerRows(servers),
    filterable: true,
    onSelect: async (value: string) => {
      if (value === RESCAN_VALUE) {
        await discoverAndOpen(controller)
        return
      }
      const server = byUrl.get(value)
      if (server?.current === true && server.reachable) {
        controller.flash?.(`Already connected to ${server.name.length > 0 ? server.name : server.label}`, 3)
        return
      }
      const name = server !== undefined && server.name.length > 0 ? server.name : undefined
      await requestSwitchFlareEndpoint(controller, value, name, configuredUrl.length > 0 ? { configuredUrl } : {})
    },
  }
  controller.openPicker?.(spec)
}

/**
 * Dispatch `/servers`: no arguments opens the picker, `rm <url>` forgets a saved
 * endpoint, and anything else is a URL to switch to directly.
 */
export async function runServersCommand(controller: ProfileController, args: string): Promise<void> {
  const host = controller.profileHost
  if (!hasServerVerbs(host)) {
    host.addNotice('servers needs the flare provider and bridge in this profile', 'warn')
    return
  }
  const trimmed = args.trim()
  if (trimmed.length === 0) {
    await openServersPicker(controller)
    return
  }
  const parts = trimmed.split(/\s+/)
  const first = parts[0] ?? ''
  if (first === 'rm' || first === 'remove') {
    const target = parts.slice(1).join(' ').trim()
    if (target.length === 0) {
      host.addNotice('Usage: /servers [<url>|rm <url>]', 'dim')
      return
    }
    removeSavedServer(controller, target)
    return
  }
  // A direct `/servers <url>` for the endpoint the profile was configured with (remembered
  // from an earlier discovery round) is a trusted switch: no credential-sending prompt,
  // just like selecting that same server from the picker.
  const configuredUrl = rememberedConfiguredEndpoint(controller)
  await requestSwitchFlareEndpoint(
    controller,
    trimmed,
    undefined,
    configuredUrl === undefined ? {} : { configuredUrl },
  )
}
