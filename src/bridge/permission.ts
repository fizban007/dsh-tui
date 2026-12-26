/**
 * How one `session/set-permission` request reads, and how it is applied to a session.
 *
 * The TUI switches presets through the `/permission <preset>` slash command (a
 * `session/query`), which needs a live agent turn and a prompt. A headless run
 * (`dst exec --permission <preset>`) has to set the preset BEFORE its first prompt, when the
 * session may not even have a record yet — so the bridge exposes the same switch as a verb,
 * calling the `permissionPresets` service's own `set(session, preset)` (the method the
 * service's `/permission` command calls), which appends the durable `permission/preset`
 * event and updates the sandbox-mode and approval-policy knobs through their setters.
 *
 * Everything here is pure apart from the service calls: the request validation, the
 * capability check (the service is absent on a profile that does not mount permission
 * presets) and the unknown-preset rejection are decided before a session is provisioned, so
 * an invalid request never creates one on the way to failing.
 */

/** The `permissionPresets` service surface this verb uses. */
export interface PermissionPresetServiceLike {
  /** Switch one live session to a preset (`PermissionPresetService.set`). */
  set?(session: unknown, preset: string): void
  /** The preset a session currently resolves to, after the switch. */
  current?(session: unknown): string | undefined
  /** The preset names the profile offers, when the service advertises them. */
  names?: readonly unknown[]
}

/** The validated parameters of one `session/set-permission` request. */
export interface SetPermissionRequest {
  sessionId: string
  preset: string
}

/**
 * Read and validate the request parameters (`{ sessionId, preset }`).
 *
 * Both are required non-empty strings; a whitespace-only `preset` is empty after trimming
 * (preset names carry no padding), so it is refused the same way. Throws `TypeError`, which
 * the JSON-RPC layer answers as an invalid-params error.
 */
export function resolveSetPermissionRequest(params: unknown): SetPermissionRequest {
  const p = (params ?? {}) as Record<string, unknown>
  const sessionId = p.sessionId
  const rawPreset = p.preset
  if (typeof sessionId !== 'string' || sessionId.length === 0) throw new TypeError('sessionId must be a non-empty string')
  if (typeof rawPreset !== 'string') throw new TypeError('preset must be a non-empty string')
  const preset = rawPreset.trim()
  if (preset.length === 0) throw new TypeError('preset must be a non-empty string')
  return { sessionId, preset }
}

/**
 * The `permissionPresets` service, or an error naming what the verb needs.
 *
 * A profile that does not mount the service (or an older build without `set`) cannot
 * switch presets; the verb is unadvertised there, and a direct call fails with this
 * message instead of a silent no-op.
 */
export function requirePermissionPresetService(presets: unknown): PermissionPresetServiceLike {
  if (presets === undefined || presets === null
    || typeof (presets as PermissionPresetServiceLike).set !== 'function') {
    throw new Error('session/set-permission needs the permissionPresets service in this profile')
  }
  return presets as PermissionPresetServiceLike
}

/** The switchable preset names the service lists, or `undefined` when it lists none. */
export function permissionPresetNames(presets: PermissionPresetServiceLike): string[] | undefined {
  if (!Array.isArray(presets.names)) return undefined
  const names = presets.names.filter((name): name is string => typeof name === 'string' && name.length > 0)
  return names.length === 0 ? undefined : names
}

/**
 * Refuse a preset the service does not offer, naming the ones it does.
 *
 * The message matches the dsh `/permission` command's own wording (`unknown preset "…"
 * (available: …)`) so a headless denial reads like the interactive one. A service that does
 * not advertise its names is left to its own `set` to accept or refuse the preset.
 */
export function assertKnownPermissionPreset(presets: PermissionPresetServiceLike, preset: string): void {
  const names = permissionPresetNames(presets)
  if (names === undefined || names.includes(preset)) return
  throw new Error(`unknown permission preset "${preset}" (available: ${names.join(', ')})`)
}

/**
 * Apply one `session/set-permission` request to a session.
 *
 * Order: the service and the preset are checked first (so an absent service or an unknown
 * preset never provisions a session), then `sessionFor` resolves the session's Session
 * object (the bridge provisions the record under the initialized route when the session is
 * fresh), then the service's `set(session, preset)` performs the switch. The answer names
 * the preset the session resolves to afterwards — `current(session)` when the service
 * reports one, otherwise the requested preset.
 *
 * @param presetsRaw the `permissionPresets` service (or `undefined` when not mounted)
 * @param request the validated request
 * @param sessionFor resolves the Session the switch appends to
 * @returns `{ preset }`, the session's selection after the switch
 */
export async function setSessionPermission(
  presetsRaw: unknown,
  request: SetPermissionRequest,
  sessionFor: () => Promise<unknown>,
): Promise<{ preset: string }> {
  const presets = requirePermissionPresetService(presetsRaw)
  assertKnownPermissionPreset(presets, request.preset)
  const session = await sessionFor()
  presets.set!(session, request.preset)
  const current = typeof presets.current === 'function' ? presets.current(session) : undefined
  return { preset: typeof current === 'string' && current.length > 0 ? current : request.preset }
}
