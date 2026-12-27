/**
 * Pure `--resume <id-or-title>` resolution for the interactive TUI and `dst exec`.
 *
 * Matching is tiered so existing id-based resumes stay exact and predictable:
 *   1. exact session id;
 *   2. unique session-id prefix of at least six characters;
 *   3. exact normalized title (case-folded, with `-`, `_` and whitespace collapsed to one
 *      space, so `fix-login-bug` matches `Fix login bug`);
 *   4. unique normalized title substring.
 *
 * Every tier fails closed on ambiguity — it never guesses — listing each matching
 * candidate as `<short-id>  <title>`.
 */

/** The fields the resume resolver reads from one listed session. */
export interface ResumeCandidate {
  sessionId: string
  title?: string
}

/** The minimum id prefix length accepted as a prefix match. */
export const MIN_RESUME_ID_PREFIX = 6

/** How many stored sessions `--resume <id-or-title>` asks `session/list` to scan. */
export const RESUME_SCAN_LIMIT = 1000

/** Failure to resolve a `--resume` argument, with its matching candidates when ambiguous. */
export class ResumeSessionMatchError extends Error {
  readonly code: 'not-found' | 'ambiguous'
  readonly candidates: readonly ResumeCandidate[]

  constructor(message: string, code: 'not-found' | 'ambiguous', candidates: readonly ResumeCandidate[] = []) {
    super(message)
    this.name = 'ResumeSessionMatchError'
    this.code = code
    this.candidates = candidates
  }
}

/** Normalize a title for matching: lowercase, collapse `-`, `_` and whitespace to single spaces. */
export function normalizeResumeTitle(title: string): string {
  return title
    .trim()
    .toLowerCase()
    .replace(/[-_]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

/** A terminal-safe one-line candidate title for error listings. */
function displayTitle(title: string | undefined): string {
  const clean = typeof title === 'string'
    ? title.replace(/[\u0000-\u001f\u007f-\u009f\u200b\u200e\u200f\u202a-\u202e\u2060-\u206f\ufeff]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
    : ''
  return clean.length > 0 ? clean : '(untitled)'
}

/** One candidate line: `<short-id>  <title>`. */
export function resumeCandidateLabel(candidate: ResumeCandidate): string {
  const shortId = candidate.sessionId.slice(0, 8) || candidate.sessionId
  return `${shortId}  ${displayTitle(candidate.title)}`
}

function uniqueMatch(
  matches: readonly ResumeCandidate[],
  query: string,
): ResumeCandidate {
  if (matches.length === 1) return matches[0]!
  const lines = matches.map(candidate => `  ${resumeCandidateLabel(candidate)}`).join('\n')
  throw new ResumeSessionMatchError(
    `Ambiguous session "${query}" — multiple sessions match:\n${lines}`,
    'ambiguous',
    matches,
  )
}

/**
 * Resolve one `--resume` argument against the listed sessions.
 *
 * @throws ResumeSessionMatchError when no session matches or a tier has several matches
 */
export function resolveResumeSession(
  arg: string,
  sessions: readonly ResumeCandidate[],
): ResumeCandidate {
  const query = typeof arg === 'string' ? arg.trim() : ''
  const candidates = sessions.filter(session =>
    session !== null
    && typeof session === 'object'
    && typeof session.sessionId === 'string'
    && session.sessionId.length > 0)

  // Priority 1: exact session id (backwards-compatible with every UUID resume).
  const exactId = candidates.filter(session => session.sessionId === query)
  if (exactId.length > 0) return uniqueMatch(exactId, query)

  // Priority 2: unique id prefix of at least six characters.
  if (query.length >= MIN_RESUME_ID_PREFIX) {
    const prefixMatches = candidates.filter(session => session.sessionId.startsWith(query))
    if (prefixMatches.length > 0) return uniqueMatch(prefixMatches, query)
  }

  const key = normalizeResumeTitle(query)
  if (key.length > 0) {
    // Priority 3: exact normalized title.
    const exactTitle = candidates.filter(session =>
      typeof session.title === 'string' && normalizeResumeTitle(session.title) === key)
    if (exactTitle.length > 0) return uniqueMatch(exactTitle, query)

    // Priority 4: normalized title substring.
    const substring = candidates.filter(session =>
      typeof session.title === 'string' && normalizeResumeTitle(session.title).includes(key))
    if (substring.length > 0) return uniqueMatch(substring, query)
  }

  throw new ResumeSessionMatchError(`No session matching "${query}"`, 'not-found')
}

/**
 * Resolve `--resume <id-or-title>` through a session-list call.
 *
 * A server without `session/list` (or a listing that lacks a `sessions` array, as older
 * bridges and test stubs may answer) keeps the legacy behaviour: the argument is treated
 * as an exact session id. A valid listing with no match fails with the resolver error.
 */
export async function lookupResumeSessionId(
  arg: string,
  listSessions: () => Promise<unknown>,
): Promise<string> {
  const query = typeof arg === 'string' ? arg.trim() : ''
  let listing: unknown
  try {
    listing = await listSessions()
  } catch {
    return query
  }
  const raw = listing !== null && typeof listing === 'object'
    ? (listing as { sessions?: unknown }).sessions
    : undefined
  if (!Array.isArray(raw)) return query
  const candidates: ResumeCandidate[] = []
  for (const entry of raw) {
    if (entry === null || typeof entry !== 'object') continue
    const record = entry as Record<string, unknown>
    if (typeof record.sessionId !== 'string' || record.sessionId.length === 0) continue
    const title = typeof record.title === 'string' ? record.title : undefined
    candidates.push({ sessionId: record.sessionId, ...(title === undefined ? {} : { title }) })
  }
  return resolveResumeSession(query, candidates).sessionId
}
