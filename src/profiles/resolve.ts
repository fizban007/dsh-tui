/**
 * Which profile extension is active for a connection.
 *
 * The capability-first decision lives in `profile-kind.ts` (shared with the headless
 * `exec-resolve.ts`, which needs the same rule without loading the UI stack); this module
 * maps that kind to the profile extension itself.
 */
import type { SessionState } from '../core/session.js'
import { dstProfile } from './dst/index.js'
import { flareProfile } from './flare/index.js'
import { resolveProfileKind, type ProfileKindInput } from './profile-kind.js'
import type { ProfileExtension } from './types.js'

export type ResolveProfileInput = ProfileKindInput

/** Resolve the profile extension that applies to this connection. */
export function resolveProfile(input: ResolveProfileInput = {}): ProfileExtension {
  return resolveProfileKind(input) === 'flare' ? flareProfile : dstProfile
}

/**
 * The profile extension a render belongs to: the session's resolved profile when the
 * controller set one, else the fallback resolution from the session's dsh profile name
 * (unit tests and stubs build bare states).
 *
 * Lives here, not in the core renderer: the core resolves no profile by name, so it does
 * not import this registry (which imports the profiles, which import the renderer).
 */
export function profileOf(state: SessionState): ProfileExtension {
  return (state.profileExtension as ProfileExtension | undefined) ?? resolveProfile({ profile: state.dshProfile })
}
