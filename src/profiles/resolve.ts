/**
 * Which profile extension is active for a connection.
 *
 * Capability-first: the bridge advertises `flare/*` methods only when the attached
 * profile mounts the Flare plugin (`plugins/flare/`), so the advertisement (or, failing that, the
 * composed profile rows) decides — never the profile's name alone. The name is a
 * last resort only when neither capability nor rows are known (e.g. a stock SDK
 * server with no `--dump-config` rows).
 */
import type { SessionState } from '../core/session.js'
import type { DshRow } from '../types.js'
import { dstProfile } from './dst/index.js'
import { flareProfile } from './flare/index.js'
import type { ProfileExtension } from './types.js'

export interface ResolveProfileInput {
  /** Extension methods the bridge advertised in `initialize`. */
  bridgeMethods?: readonly string[]
  /** Composed profile rows from `dsh --dump-config`. */
  rows?: readonly DshRow[]
  /** The target's dsh profile name (fallback only). */
  profile?: string
}

/** The Flare rows a profile mounts when the Flare plugins (`plugins/flare/`) are inserted. */
const FLARE_ROWS = new Set(['flare-agent', 'llm-flare'])

function hasFlareRow(rows: readonly DshRow[] | undefined): boolean {
  if (rows === undefined) return false
  return rows.some(row => FLARE_ROWS.has(row.id) && row.disabled !== true)
}

/** Resolve the profile extension that applies to this connection. */
export function resolveProfile(input: ResolveProfileInput = {}): ProfileExtension {
  const { bridgeMethods, rows, profile } = input
  // Capability first — but only when we actually know something.
  if (bridgeMethods !== undefined || rows !== undefined) {
    if (bridgeMethods?.some(method => method.startsWith('flare/')) === true) return flareProfile
    if (hasFlareRow(rows)) return flareProfile
    return dstProfile
  }
  return profile === 'flare' ? flareProfile : dstProfile
}

/**
 * The profile extension a render belongs to: the session's resolved profile when the
 * controller set one, else the fallback resolution from the session's profile name
 * (unit tests and stubs build bare states).
 *
 * Lives here, not in the core renderer: the core resolves no profile by name, so it does
 * not import this registry (which imports the profiles, which import the renderer).
 */
export function profileOf(state: SessionState): ProfileExtension {
  return (state.profileExtension as ProfileExtension | undefined) ?? resolveProfile({ profile: state.profile })
}
