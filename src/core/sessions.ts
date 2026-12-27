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

/** Minimum non-whitespace characters a picker filter needs before asking the bridge. */
export const SESSION_SEARCH_MIN_QUERY_CHARS = 2
/** Longest accepted search query (`session/search` caps at this many UTF-16 code units). */
export const SESSION_SEARCH_MAX_QUERY_CHARS = 200
/** Default number of workspace search hits a request asks for. */
export const SESSION_SEARCH_DEFAULT_LIMIT = 25
/** Largest number of workspace search hits a request may ask for. */
export const SESSION_SEARCH_MAX_LIMIT = 50
/** Longest snippet returned by `session/search` (ellipsis included). */
export const SESSION_SEARCH_SNIPPET_CHARS = 160
/** Longest title returned by `session/search` (ellipsis included). */
export const SESSION_SEARCH_TITLE_CHARS = 120
/** Deepest fork nesting the session picker indents under an on-page parent. */
export const SESSION_LINEAGE_MAX_DEPTH = 4

/** Semantic field the host's full-text session index matched. */
export type SessionSearchField = 'title' | 'prompt' | 'response' | 'thinking' | 'tool-call' | 'tool-result'

const SESSION_SEARCH_FIELDS: ReadonlySet<string> = new Set<SessionSearchField>([
  'title', 'prompt', 'response', 'thinking', 'tool-call', 'tool-result',
])

/** Whether `value` is one of the session-search semantic field names. */
export function isSessionSearchField(value: unknown): value is SessionSearchField {
  return typeof value === 'string' && SESSION_SEARCH_FIELDS.has(value)
}

/** One bounded, sanitized `session/search` hit (no raw transcript text ever leaves the bridge). */
export interface SessionSearchHit {
  sessionId: string
  title?: string
  field?: SessionSearchField
  snippet?: string
  updatedAt?: number
  score?: number
}

/** The `session/search` response: bounded hits plus whether the index still has work to do. */
export interface SessionSearchResult {
  hits: SessionSearchHit[]
  indexing: boolean
}

/** The compact picker-facing slice of a session search hit. */
export interface SessionSearchPickerRow {
  label: string
  detail?: string
  value: string
  /** Extra metadata local filtering searches but never paints (e.g. the full session id). */
  keywords?: string
  /** The query this row matched in the host index; keeps the row visible under that exact filter. */
  searchMatch?: string
}

/** The fields fork-lineage ordering needs from a listed session. */
export interface SessionLineageInput {
  sessionId: string
  parentSession?: string
  updatedAt?: number
  createdAt?: number
}

/** One session in lineage render order with its tree marker and parent visibility. */
export interface SessionLineageEntry<T extends SessionLineageInput = SessionLineageInput> {
  session: T
  /** Indentation depth under an on-page parent (0 for roots and off-page orphans). */
  depth: number
  /** Tree marker prefix for the row label (`├─ ` / `└─ `, nested with continuation bars). */
  prefix: string
  /** Whether the session's parent is on the same page and rendered above it. */
  parentOnPage: boolean
  /** The parent id when it is not on this page; render as {@link sessionForkOfTag}. */
  offPageParent?: string
}

/** Compact `fork of <parent8>` tag for a fork whose parent is not on the page. */
export function sessionForkOfTag(parentSession: string): string {
  return `fork of ${parentSession.slice(0, 8)}`
}

/**
 * Order listed sessions (already newest-first) into fork-lineage render order.
 *
 * Roots keep their input order. A session whose parent is on the page follows its
 * parent as an indented child with `├─ ` / `└─ ` tree markers; nested levels carry
 * continuation bars for their ancestors. An orphan whose parent is not on the page
 * stays a root and carries `offPageParent` so the picker can show a `fork of <id8>` tag.
 * A `visited` set and a bounded depth keep cycles and very deep chains safe: cycle
 * members are emitted as roots and children past the depth cap are promoted to roots.
 */
export function orderSessionsByLineage<T extends SessionLineageInput>(
  sessions: readonly T[],
): Array<SessionLineageEntry<T>> {
  const byId = new Map<string, T>()
  for (const session of sessions) {
    if (typeof session.sessionId === 'string' && session.sessionId.length > 0 && !byId.has(session.sessionId)) {
      byId.set(session.sessionId, session)
    }
  }
  const parentOf = (session: T): string | undefined => (
    typeof session.parentSession === 'string' && session.parentSession.length > 0 ? session.parentSession : undefined
  )
  const recency = (session: T): number => {
    const updated = typeof session.updatedAt === 'number' && Number.isFinite(session.updatedAt) ? session.updatedAt : 0
    const created = typeof session.createdAt === 'number' && Number.isFinite(session.createdAt) ? session.createdAt : 0
    return Math.max(updated, created)
  }
  const newestFirst = (list: readonly T[]): T[] => [...list].sort((left, right) => recency(right) - recency(left))
  const children = new Map<string, T[]>()
  for (const session of sessions) {
    const parent = parentOf(session)
    if (parent === undefined || parent === session.sessionId || !byId.has(parent)) continue
    const list = children.get(parent) ?? []
    list.push(session)
    children.set(parent, list)
  }
  for (const [parent, list] of children) children.set(parent, newestFirst(list))
  const ordered: Array<SessionLineageEntry<T>> = []
  const visited = new Set<string>()
  const walk = (
    session: T,
    depth: number,
    ancestorLast: readonly boolean[],
    isLast: boolean,
    offPageParent?: string,
  ): void => {
    if (visited.has(session.sessionId)) return
    visited.add(session.sessionId)
    const prefix = depth === 0
      ? ''
      : `${ancestorLast.map(last => (last ? '   ' : '│  ')).join('')}${isLast ? '└─ ' : '├─ '}`
    ordered.push({
      session,
      depth,
      prefix,
      parentOnPage: depth > 0 && offPageParent === undefined,
      ...(offPageParent === undefined ? {} : { offPageParent }),
    })
    const kids = (children.get(session.sessionId) ?? []).filter(kid => !visited.has(kid.sessionId))
    if (kids.length === 0) return
    if (depth >= SESSION_LINEAGE_MAX_DEPTH) {
      // Past the depth cap, promote descendants to roots with the off-page tag rather than
      // dropping them from the picker; the visited set still prevents cycles.
      for (const kid of kids) walk(kid, 0, [], true, session.sessionId)
      return
    }
    const childAncestors = depth === 0 ? [] : [...ancestorLast, isLast]
    kids.forEach((kid, index) => {
      walk(kid, depth + 1, childAncestors, index === kids.length - 1)
    })
  }
  const roots: T[] = []
  for (const session of sessions) {
    if (visited.has(session.sessionId)) continue
    const parent = parentOf(session)
    if (parent !== undefined && parent !== session.sessionId && byId.has(parent)) continue
    roots.push(session)
  }
  for (const session of newestFirst(roots)) {
    if (visited.has(session.sessionId)) continue
    const parent = parentOf(session)
    if (parent !== undefined && parent !== session.sessionId) walk(session, 0, [], true, parent)
    else walk(session, 0, [], true)
  }
  // Cycle members are unreachable from any root: emit each path as roots so no entry is lost.
  for (const session of sessions) {
    if (!visited.has(session.sessionId)) walk(session, 0, [], true)
  }
  return ordered
}

/** Trim and bound a search query to the bridge's accepted length (surrogate-safe). */
export function boundSessionSearchQuery(query: string): string {
  const trimmed = query.trim()
  if (trimmed.length <= SESSION_SEARCH_MAX_QUERY_CHARS) return trimmed
  let cut = trimmed.slice(0, SESSION_SEARCH_MAX_QUERY_CHARS)
  const last = cut.charCodeAt(cut.length - 1)
  if (last >= 0xd800 && last <= 0xdbff) cut = cut.slice(0, -1)
  return cut.trimEnd()
}

/** Normalize a caller query to a non-empty bounded string, or `undefined` when it is empty. */
export function normalizeSessionSearchQuery(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined
  const trimmed = raw.trim()
  if (trimmed.length === 0) return undefined
  const bounded = boundSessionSearchQuery(trimmed)
  return bounded.length > 0 ? bounded : undefined
}

/**
 * The query a picker filter should search for, or `undefined` when it is below the
 * two-non-whitespace-character threshold (so single letters stay purely local).
 */
export function sessionSearchQueryFromFilter(filter: unknown): string | undefined {
  if (typeof filter !== 'string') return undefined
  const trimmed = filter.trim()
  if (trimmed.length === 0) return undefined
  const nonWhitespace = [...trimmed.replace(/\s+/gu, '')].length
  if (nonWhitespace < SESSION_SEARCH_MIN_QUERY_CHARS) return undefined
  return boundSessionSearchQuery(trimmed)
}

/** Bound a requested hit limit: default 25, clamped to 50. */
export function boundSessionSearchLimit(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 1) return SESSION_SEARCH_DEFAULT_LIMIT
  return Math.min(Math.floor(value), SESSION_SEARCH_MAX_LIMIT)
}

/** Validate and bound a `session/search` response received over the bridge. */
export function normalizeSessionSearchResult(raw: unknown, limit?: unknown): SessionSearchResult {
  const record = raw !== null && typeof raw === 'object' ? raw as Record<string, unknown> : {}
  const rawHits = Array.isArray(record.hits) ? record.hits : []
  const cap = boundSessionSearchLimit(limit)
  const hits: SessionSearchHit[] = []
  const seen = new Set<string>()
  for (const item of rawHits) {
    if (hits.length >= cap) break
    if (item === null || typeof item !== 'object') continue
    const row = item as Record<string, unknown>
    if (typeof row.sessionId !== 'string' || row.sessionId.length === 0 || seen.has(row.sessionId)) continue
    seen.add(row.sessionId)
    const hit: SessionSearchHit = { sessionId: row.sessionId }
    if (typeof row.title === 'string' && row.title.length > 0) hit.title = row.title
    if (isSessionSearchField(row.field)) hit.field = row.field
    if (typeof row.snippet === 'string' && row.snippet.length > 0) hit.snippet = row.snippet
    if (typeof row.updatedAt === 'number' && Number.isFinite(row.updatedAt)) hit.updatedAt = row.updatedAt
    if (typeof row.score === 'number' && Number.isFinite(row.score)) hit.score = row.score
    hits.push(hit)
  }
  return { hits, indexing: record.indexing === true }
}

/** The compact field badge a picker row shows (tool fields collapse to `tool`). */
export function sessionSearchFieldLabel(field: SessionSearchField): string {
  return field === 'tool-call' || field === 'tool-result' ? 'tool' : field
}

/** Render one hit as the picker's compact match line: `[field] sanitized snippet`. */
export function formatSessionSearchMatch(hit: SessionSearchHit): string | undefined {
  const snippet = typeof hit.snippet === 'string' ? hit.snippet.trim() : ''
  const badge = hit.field === undefined ? '' : `[${sessionSearchFieldLabel(hit.field)}]`
  if (badge.length > 0 && snippet.length > 0) return `${badge} ${snippet}`
  if (badge.length > 0) return badge
  return snippet.length > 0 ? snippet : undefined
}

/**
 * Merge ranked host search hits into the metadata page rows for the session picker.
 *
 * Host hits lead in rank order (enriching a metadata row when present and adding a
 * row for a session that was not on the initial page); the remaining metadata rows
 * follow unchanged so local title/preview/id filtering still works instantly.
 */
export function mergeSessionSearchRows<T extends SessionSearchPickerRow>(
  baseRows: readonly T[],
  hits: readonly SessionSearchHit[],
  options: { query: string; currentSessionId?: string; limit?: number; excludeSessionIds?: readonly string[] },
): SessionSearchPickerRow[] {
  const matchQuery = options.query.trim()
  const excluded = new Set(options.excludeSessionIds ?? [])
  const baseById = new Map<string, T>()
  for (const row of baseRows) if (!baseById.has(row.value)) baseById.set(row.value, row)
  const maxHits = boundSessionSearchLimit(options.limit)
  const seen = new Set<string>()
  const merged: SessionSearchPickerRow[] = []
  for (const hit of hits) {
    if (excluded.has(hit.sessionId)) continue
    if (seen.has(hit.sessionId) || seen.size >= maxHits) continue
    seen.add(hit.sessionId)
    const base = baseById.get(hit.sessionId)
    const matchDetail = formatSessionSearchMatch(hit)
    const title = typeof hit.title === 'string' ? hit.title.trim() : ''
    if (base !== undefined) {
      const replaceUntitled = base.label.startsWith('(untitled)') && title.length > 0
      const label = replaceUntitled ? `${title}${base.label.includes('(current)') ? '  (current)' : ''}` : base.label
      const detail = matchDetail ?? base.detail
      merged.push({
        ...base,
        label,
        ...(detail === undefined ? {} : { detail }),
        keywords: [base.keywords ?? '', title, hit.sessionId, hit.snippet ?? ''].filter(part => part.length > 0).join(' '),
        searchMatch: matchQuery,
      })
    } else {
      const isCurrent = options.currentSessionId !== undefined && hit.sessionId === options.currentSessionId
      const label = `${title.length > 0 ? title : '(untitled)'}${isCurrent ? '  (current)' : ''}`
      const detail = matchDetail ?? hit.sessionId.slice(0, 8)
      merged.push({
        label,
        detail,
        value: hit.sessionId,
        keywords: [title, hit.sessionId, hit.snippet ?? ''].filter(part => part.length > 0).join(' '),
        searchMatch: matchQuery,
      })
    }
  }
  for (const base of baseRows) {
    if (!seen.has(base.value) && !excluded.has(base.value)) merged.push({ ...base })
  }
  return merged
}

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
