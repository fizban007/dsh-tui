/**
 * Which profile extension is active for a connection.
 *
 * The capability-first decision lives in `profile-kind.ts` (shared with the headless
 * `exec-resolve.ts`, which needs the same rule without loading the UI stack); this module
 * maps that kind to the profile extension itself.
 */
import { dstProfile } from './dst/index.js'
import { flareProfile } from './flare/index.js'
import { resolveProfileKind, type ProfileKindInput } from './profile-kind.js'
import type { ProfileExtension } from './types.js'

export type ResolveProfileInput = ProfileKindInput

/** Resolve the profile extension that applies to this connection. */
export function resolveProfile(input: ResolveProfileInput = {}): ProfileExtension {
  return resolveProfileKind(input) === 'flare' ? flareProfile : dstProfile
}
