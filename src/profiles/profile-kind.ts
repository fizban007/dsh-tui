/**
 * Which profile a connection belongs to, decided capability-first.
 *
 * Capability-first: the bridge advertises `flare/*` methods only when the attached
 * profile mounts the Flare plugin (`plugins/flare/`), so the advertisement (or, failing
 * that, the composed profile rows) decides — never the profile's name alone. The name is
 * a last resort only when neither capability nor rows are known (e.g. a stock SDK
 * server with no `--dump-config` rows).
 *
 * The decision lives here, free of any profile module, so the full profile registry
 * (`resolve.ts`, which loads both profiles and with them the UI stack) and the headless
 * `dst exec` event resolver (`exec-resolve.ts`, which loads only the two
 * `exec-events` modules) share one rule.
 */
import type { DshRow } from '../types.js'

export interface ProfileKindInput {
  /** Extension methods the bridge advertised in `initialize`. */
  bridgeMethods?: readonly string[]
  /** Composed profile rows from `dsh --dump-config`. */
  rows?: readonly DshRow[]
  /** The target's dsh profile name (fallback only). */
  profile?: string
}

/** Which profile extension a connection belongs to. */
export type ProfileKind = 'flare' | 'dst'

/** The Flare rows a profile mounts when the Flare plugins (`plugins/flare/`) are inserted. */
const FLARE_ROWS = new Set(['flare-agent', 'llm-flare'])

function hasFlareRow(rows: readonly DshRow[] | undefined): boolean {
  if (rows === undefined) return false
  return rows.some(row => FLARE_ROWS.has(row.id) && row.disabled !== true)
}

/** Resolve the profile kind that applies to this connection. */
export function resolveProfileKind(input: ProfileKindInput = {}): ProfileKind {
  const { bridgeMethods, rows, profile } = input
  // Capability first — but only when we actually know something.
  if (bridgeMethods !== undefined || rows !== undefined) {
    if (bridgeMethods?.some(method => method.startsWith('flare/')) === true) return 'flare'
    if (hasFlareRow(rows)) return 'flare'
    return 'dst'
  }
  return profile === 'flare' ? 'flare' : 'dst'
}
