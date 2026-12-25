/**
 * How one `session/set-config` request reads: a read-back of the agent's current model
 * selection, or a mutation that installs a complete selection for the next step.
 *
 * The installed agent model API (`Agent.model.select`) replaces the WHOLE selection for
 * the next model step: an omitted `reasoningEffort` clears it (adapter defaults apply)
 * rather than inheriting the previous effort. A request that supplies `reasoningEffort`
 * — a value, or an explicit `null` to reset back to the adapter default — is therefore a
 * mutation even when `provider` and `model` are omitted; those two then carry over from
 * the agent's current selection. Only a request that names neither a route nor an effort
 * (`{ sessionId }`) is a read-back.
 */

/** The selection fields a session's model control reports and accepts. */
export interface ModelSelectionLike {
  provider?: unknown
  model?: unknown
  reasoningEffort?: unknown
}

/** The complete selection installed by a mutating `session/set-config`. */
export interface SessionConfigSelection {
  provider: string
  model: string
  reasoningEffort?: string
}

export type SessionConfigChange =
  /** Neither route nor effort was named: read the current selection back untouched. */
  | { kind: 'read-back' }
  /** A route or effort was named: install `selection` for the next step. */
  | { kind: 'select'; selection: SessionConfigSelection }
  /** A route or effort was named, but the agent's current selection cannot complete it. */
  | { kind: 'missing-route' }

/** Whether `params` carries an explicit `reasoningEffort` property (a value, or `null` to reset). */
export function hasReasoningEffort(params: unknown): boolean {
  return params !== null && typeof params === 'object'
    && Object.prototype.hasOwnProperty.call(params, 'reasoningEffort')
}

/**
 * Decide what a `session/set-config` request asks for, against the agent's current
 * selection.
 *
 * @param params the request parameters (`sessionId`, optional `provider`, `model` and
 *   `reasoningEffort`).
 * @param current the agent's current selection (`Agent.model.current()`), when it has one.
 */
export function resolveSessionConfigChange(
  params: any,
  current: ModelSelectionLike | undefined,
): SessionConfigChange {
  const providerNamed = typeof params?.provider === 'string'
  const modelNamed = typeof params?.model === 'string'
  const effortNamed = hasReasoningEffort(params)
  if (!providerNamed && !modelNamed && !effortNamed) return { kind: 'read-back' }
  const provider = providerNamed ? params.provider as string
    : (typeof current?.provider === 'string' ? current.provider : undefined)
  const model = modelNamed ? params.model as string
    : (typeof current?.model === 'string' ? current.model : undefined)
  if (provider === undefined || model === undefined) return { kind: 'missing-route' }
  // A named effort replaces the current one (`null`/`undefined` resets it to the adapter
  // default); with no effort named, the current effort is kept.
  let reasoningEffort: string | undefined
  if (effortNamed) {
    const requested = params.reasoningEffort
    reasoningEffort = requested === null || requested === undefined ? undefined : String(requested)
  } else {
    reasoningEffort = typeof current?.reasoningEffort === 'string' ? current.reasoningEffort : undefined
  }
  return {
    kind: 'select',
    selection: {
      provider,
      model,
      ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
    },
  }
}
