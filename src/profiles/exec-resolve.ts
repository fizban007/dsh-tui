/**
 * Headless (`dst exec`) profile-event lookup without the TUI stack.
 *
 * `dst exec --output-format ndjson` asks the active profile for a translator of its own
 * progress notifications (Flare worker forks, DST subagents). The full registry
 * (`resolve.ts`) resolves the same way but imports both profile indexes, which pull in the
 * renderers, `ui/lines.ts`, `ui/markdown.ts` and `marked` — a graph a headless run never
 * needs. This resolver applies the identical capability-first rule
 * ({@link resolveProfileKind}) and loads only the two `exec-events` modules, so the exec
 * module graph stays free of the TUI.
 */
import type { DshRow } from '../types.js'
import { createDstExecEvents } from './dst/exec-events.js'
import { createFlareExecEvents } from './flare/exec-events.js'
import { resolveProfileKind } from './profile-kind.js'
import type { ExecEventTranslator } from './types.js'

export interface ExecEventsProfileInput {
  /** Extension methods the bridge advertised in `initialize`. */
  bridgeMethods?: readonly string[]
  /** Composed profile rows from `dsh --dump-config`. */
  rows?: readonly DshRow[]
  /** The target's dsh profile name (fallback only). */
  profile?: string
}

/** Build the per-run NDJSON event translator for the profile a connection resolved to. */
export function createExecEventsForProfile(input: ExecEventsProfileInput = {}): ExecEventTranslator {
  return resolveProfileKind(input) === 'flare' ? createFlareExecEvents() : createDstExecEvents()
}
