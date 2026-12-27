/**
 * `session/list` ordering and detail extraction, kept pure so the ranking can be
 * tested without a persistence backend.
 *
 * `session/list` callers limit the result — `-c` asks for `limit: 1`, the resume
 * picker lists the newest page — and a session's *activity* is the time of its
 * newest persisted event, not the time it was created. Ranking by `createdAt`
 * first handed back the newest *created* session even when an older one had been
 * used more recently.
 *
 * Ranking needs every candidate's activity, so every log would be read on every
 * listing. A `SessionDetailCache` keyed by the snapshot's `revision` / `sizeBytes`
 * avoids re-reading a log the listing already knows is unchanged; the bridge keeps
 * one such cache per process.
 */
import { realpathSync } from 'node:fs'
import { resolve } from 'node:path'
import { environmentSecretValues, redactSecrets } from '../core/redact.js'
import {
  boundSessionSearchLimit,
  boundSessionSearchQuery,
  isSessionSearchField,
  SESSION_SEARCH_MAX_QUERY_CHARS,
  SESSION_SEARCH_SNIPPET_CHARS,
  SESSION_SEARCH_TITLE_CHARS,
  type SessionSearchHit,
  type SessionSearchResult,
} from '../core/sessions.js'
import { sanitizeErrorText } from './context.js'

/** A listed session with the activity time its log reports. */
export interface ListedSession {
  sessionId: string
  cwd: string
  createdAt: number
  /** Time of the session's newest persisted event; absent when its log was unreadable. */
  updatedAt?: number
  live: boolean
  title?: string
  preview?: string
  /** Direct parent session id when the stored header records fork lineage. */
  parentSession?: string
}

/** What the listing derives from a session's log: its last activity, title and preview. */
export interface SessionDetail {
  updatedAt: number
  title?: string
  preview?: string
}

/** One cached detail plus the snapshot stamp it was read at. */
export interface CachedSessionDetail {
  /** The `revision` / `sizeBytes` the listing reported when the log was read. */
  stamp: string
  detail: SessionDetail
}

/**
 * A per-session cache of the detail a listing derived from a log.
 *
 * Every candidate in a `session/list` has to be read for its activity time, so a
 * listing with many sessions (or `-c`, which needs the oldest one too) re-reads
 * every log each time. The snapshot the listing already carries names the log's
 * revision and size, so an entry read at that same stamp is reused and only a
 * log that actually changed is read again.
 *
 * The cache is bounded by the store, not by a count: every listing visits every
 * candidate in the same order, so a count-bounded LRU smaller than the candidate
 * set evicts each entry just before it is needed and never hits. Instead each
 * listing calls `retain()` with the ids the store still holds, which drops the
 * entries of deleted sessions. An entry is a timestamp plus a short title and
 * preview, so one per stored session is cheap.
 */
export interface SessionDetailCache {
  get(sessionId: string): CachedSessionDetail | undefined
  set(sessionId: string, entry: CachedSessionDetail): void
  delete(sessionId: string): void
  /** Drop every entry whose session is not in `sessionIds` (the store's current ids). */
  retain(sessionIds: ReadonlySet<string>): void
  readonly size: number
}

/** A fresh detail cache for {@link listSessionsFrom}. */
export function createSessionDetailCache(): SessionDetailCache {
  const entries = new Map<string, CachedSessionDetail>()
  return {
    get(sessionId) {
      return entries.get(sessionId)
    },
    set(sessionId, entry) {
      entries.set(sessionId, entry)
    },
    delete(sessionId) {
      entries.delete(sessionId)
    },
    retain(sessionIds) {
      for (const id of [...entries.keys()]) if (!sessionIds.has(id)) entries.delete(id)
    },
    get size() {
      return entries.size
    },
  }
}

/**
 * The identity of a stored log as the listing reports it: the backend's `revision`
 * (which the jsonl store builds from dev/ino/size/mtime/ctime) and `sizeBytes`.
 * `undefined` when the backend reports neither, so nothing is cached for it and the
 * log is read every time — a stale detail would be worse than a re-read.
 */
function snapshotStamp(snapshot: any): string | undefined {
  const revision = typeof snapshot?.revision === 'string' && snapshot.revision.length > 0 ? snapshot.revision : undefined
  const size = typeof snapshot?.sizeBytes === 'number' && Number.isFinite(snapshot.sizeBytes) ? `size:${snapshot.sizeBytes}` : undefined
  if (revision === undefined && size === undefined) return undefined
  return `${revision ?? ''}|${size ?? ''}`
}

function finite(value: number | undefined): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0
}

/**
 * When a session was last used: the newest event time when the log was read, and
 * the creation time otherwise (an unreadable or empty session has no activity
 * beyond its creation).
 */
export function sessionActivityTime(session: { createdAt?: number; updatedAt?: number }): number {
  return Math.max(finite(session.createdAt), finite(session.updatedAt))
}

/**
 * Rank sessions by last activity, newest first. Ties fall back to creation time and
 * then to the session id, so the order is stable across calls.
 */
export function rankSessionsByActivity<T extends { sessionId: string; createdAt: number; updatedAt?: number }>(sessions: readonly T[]): T[] {
  return [...sessions].sort((left, right) =>
    sessionActivityTime(right) - sessionActivityTime(left)
    || finite(right.createdAt) - finite(left.createdAt)
    || left.sessionId.localeCompare(right.sessionId))
}

/**
 * The `limit` most recently active sessions — the page `session/list` returns.
 * The ranking happens before the slice, so a small limit (`-c` uses 1) still
 * lands on the session that was used last.
 */
export function selectSessionPage<T extends { sessionId: string; createdAt: number; updatedAt?: number }>(
  sessions: readonly T[],
  limit: number,
): { page: T[]; total: number } {
  const ranked = rankSessionsByActivity(sessions)
  const count = Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : ranked.length
  return { page: ranked.slice(0, count), total: ranked.length }
}

/** The `session/list` request parameters the bridge honours. */
export interface SessionQuery {
  cwd?: string
  limit?: number
  /** `false` drops the title/preview/activity fields; the ranking is the same. */
  titles?: boolean
}

/** The slice of `sessionPersistence` that listing needs. */
export interface SessionPersistenceLike {
  list(options?: unknown): Promise<readonly any[]>
  open(id: string, access: 'read'): Promise<{ read(): Promise<{ events?: unknown[] }>; close(): Promise<void> }>
}

const DEFAULT_LIMIT = 25

/**
 * The path `session/list` compares a working directory by: the resolved path, canonicalized
 * through `realpathSync` when it exists.
 *
 * dsh stores `realpathSync(cwd)` in a session header, so a TUI started through a symlinked
 * checkout (`~/s/dsh-tui` -> `/home/user/src/dsh-tui`) sends the symlink while every stored
 * header carries the target and `-c` / `/sessions` matched nothing. A path that no longer
 * exists (or cannot be resolved) falls back to the plain resolved form.
 */
export function canonicalPath(value: string): string {
  const resolved = resolve(value)
  try {
    return realpathSync(resolved)
  } catch {
    return resolved
  }
}

/** Apply a session's log detail to its listing entry. */
function applyDetail(session: ListedSession, detail: SessionDetail): void {
  session.updatedAt = detail.updatedAt
  if (detail.title !== undefined) session.title = detail.title
  if (detail.preview !== undefined) session.preview = detail.preview
}

/**
 * `session/list`: the `limit` most recently active sessions whose header matches the
 * working-directory filter, with titles and previews from their logs.
 *
 * Every candidate would otherwise be read before the page is taken — the activity
 * ranking needs the newest event time — so a `limit: 1` request (`-c`) continues the
 * session that was used last rather than the one created last. With a `cache`, a log
 * whose snapshot stamp (`revision` / `sizeBytes`) has not changed since it was read is
 * served from the cache instead of being read again; a log that grew has a new stamp
 * and is read.
 */
export async function listSessionsFrom(
  persistence: SessionPersistenceLike,
  live: { has(id: string): boolean },
  params: SessionQuery = {},
  resolvePath: (value: string) => string = value => value,
  cache?: SessionDetailCache,
): Promise<{ sessions: ListedSession[]; total: number }> {
  const listed = await persistence.list({})
  // Forget sessions the store no longer holds. Every stored id counts, not just this
  // listing's working-directory matches, so listings for different directories do
  // not evict each other's entries.
  if (cache !== undefined) {
    const stored = new Set<string>()
    for (const snapshot of listed) {
      const id = snapshot?.header?.id
      if (typeof id === 'string') stored.add(id)
    }
    cache.retain(stored)
  }
  const cwdFilter = typeof params.cwd === 'string' ? resolvePath(params.cwd) : undefined
  const limit = typeof params.limit === 'number' && params.limit > 0 ? Math.floor(params.limit) : DEFAULT_LIMIT
  const sessions: ListedSession[] = []
  const stamps = new Map<string, string | undefined>()
  for (const snapshot of listed) {
    const header = snapshot?.header
    if (header === undefined || header.origin === 'subagent') continue
    if (typeof header.cwd !== 'string' || !header.cwd.startsWith('/')) continue
    if (cwdFilter !== undefined && resolvePath(header.cwd) !== cwdFilter) continue
    const parentSession = typeof header.parentSession === 'string' && header.parentSession.length > 0
      ? header.parentSession
      : undefined
    sessions.push({
      sessionId: header.id,
      cwd: header.cwd,
      createdAt: header.createdAt ?? 0,
      live: live.has(header.id),
      ...(parentSession === undefined ? {} : { parentSession }),
    })
    stamps.set(header.id, snapshotStamp(snapshot))
  }
  for (const session of sessions) {
    const stamp = stamps.get(session.sessionId)
    const cached = stamp === undefined || cache === undefined ? undefined : cache.get(session.sessionId)
    if (cached !== undefined && cached.stamp === stamp) {
      // Same revision and size as when it was read: the log cannot have changed.
      applyDetail(session, cached.detail)
      continue
    }
    try {
      const handle = await persistence.open(session.sessionId, 'read')
      try {
        const result = await handle.read()
        const detail = summarizeSessionEvents(Array.isArray(result?.events) ? result.events : [], session.createdAt)
        applyDetail(session, detail)
        if (stamp !== undefined && cache !== undefined) cache.set(session.sessionId, { stamp, detail })
      } finally {
        try { await handle.close() } catch { /* already closed */ }
      }
    } catch { /* unreadable sessions rank by their creation time */ }
  }
  const { page, total } = selectSessionPage(sessions, limit)
  if (params.titles === false) {
    // Still ranked by activity; the caller just does not want the detail fields.
    const bare = page.map(({ title: _title, preview: _preview, updatedAt: _updatedAt, ...rest }) => rest)
    return { sessions: bare, total }
  }
  return { sessions: page, total }
}

/**
 * What `session/list` derives from a session's persisted events: its last activity
 * (the newest event time, never earlier than creation), the **latest** non-empty
 * `session/title` and the first user-message preview.
 *
 * The latest title wins, not the first: a session can be renamed, and `/fork [name]`
 * appends its title to the forked log, so keeping the first title would list a renamed
 * session under its original name.
 */
export function summarizeSessionEvents(
  events: readonly any[],
  createdAt: number,
): { updatedAt: number; title?: string; preview?: string } {
  let updatedAt = finite(createdAt)
  let title: string | undefined
  let preview: string | undefined
  for (const event of events) {
    const time = event?.time
    if (typeof time === 'number' && Number.isFinite(time) && time > updatedAt) updatedAt = time
    if (event?.type === 'session/title' && typeof event.data?.title === 'string' && event.data.title.trim().length > 0) {
      title = event.data.title.trim()
    }
    if (preview === undefined && event?.type === 'user/message' && Array.isArray(event.data?.content)) {
      const sourceKind = event.data?.source?.kind
      if (sourceKind !== undefined && sourceKind !== 'user') continue
      const text = event.data.content
        .filter((block: any) => block?.type === 'text')
        .map((block: any) => String(block.text ?? ''))
        .join(' ')
        .replace(/\s+/g, ' ')
        .trim()
      if (text.length > 0) preview = text.slice(0, 120)
    }
  }
  return {
    updatedAt,
    ...(title === undefined ? {} : { title }),
    ...(preview === undefined ? {} : { preview }),
  }
}

/** Bounds and shapes for `session/search`; kept module-level so tests can read them. */
export const MAX_SESSION_SEARCH_QUERY_CHARS = SESSION_SEARCH_MAX_QUERY_CHARS
export const MAX_SESSION_SEARCH_SNIPPET_CHARS = SESSION_SEARCH_SNIPPET_CHARS
export const MAX_SESSION_SEARCH_TITLE_CHARS = SESSION_SEARCH_TITLE_CHARS

/** The request parameters `session/search` honours. */
export interface SessionSearchParams {
  query?: unknown
  cwd?: unknown
  limit?: unknown
}

/** Host options for {@link searchSessions}. */
export interface SessionSearchQueryOptions {
  /** Launch/current-session directory when the request names none. */
  defaultCwd?: string
  /** Path normalizer used for workspace scope (defaults to {@link canonicalPath}). */
  resolvePath?: (value: string) => string
}

/** Operating-system-command escape sequences, including unterminated tails. */
const SEARCH_OSC_SEQUENCE = /(?:\u001B\]|\u009D)(?:(?!\u0007|\u001B\\)[\s\S])*(?:\u0007|\u001B\\|$)/gu
/** Control-sequence-introducer escapes such as SGR color codes. */
const SEARCH_CSI_SEQUENCE = /(?:\u001B\[|\u009B)[0-?]*[ -/]*[@-~]/gu
/** Remaining two-byte ESC control sequences. */
const SEARCH_ESC_SEQUENCE = /\u001B[@-_]/gu
/** C0/C1 controls, including tabs/newlines, which collapse to spaces in a picker row. */
const SEARCH_CONTROL_CHARACTERS = /[\u0000-\u001F\u007F-\u009F]/gu
/** Directional, zero-width and BOM controls that could make displayed text deceptive. */
const SEARCH_DIRECTIONAL_CONTROL = /[\u200B\u200E\u200F\u202A-\u202E\u2060-\u2064\u2066-\u206F\uFEFF]/gu
/** Controls stripped from a session id without replacing them with visible characters. */
const SEARCH_SESSION_ID_CONTROL = /[\u0000-\u001F\u007F-\u009F\u200E\u200F\u202A-\u202E\u2066-\u2069]/gu

/**
 * Sanitize one untrusted search excerpt/title: strip terminal escape sequences and
 * control/bidi bytes, collapse whitespace, redact credential shapes and env secrets,
 * then bound the result (ellipsis included).
 */
export function sanitizeSessionSearchText(value: unknown, max: number): string {
  if (typeof value !== 'string' || value.length === 0) return ''
  const stripped = value
    .replace(SEARCH_OSC_SEQUENCE, ' ')
    .replace(SEARCH_CSI_SEQUENCE, ' ')
    .replace(SEARCH_ESC_SEQUENCE, ' ')
    .replace(SEARCH_CONTROL_CHARACTERS, ' ')
    .replace(SEARCH_DIRECTIONAL_CONTROL, '')
  if (stripped.trim().length === 0) return ''
  const redacted = redactSecrets(stripped, environmentSecretValues(process.env))
  return sanitizeErrorText(redacted, max)
}

/**
 * Normalize and bound one `session/search` query: trim, reject empty/non-string/NUL,
 * and cap length at 200 UTF-16 code units without splitting a surrogate pair.
 */
export function normalizeSessionSearchRequestQuery(raw: unknown): string {
  if (typeof raw !== 'string') throw new TypeError('session/search query must be a string')
  if (raw.includes('\u0000')) throw new TypeError('session/search query must not contain NUL')
  const trimmed = raw.trim()
  if (trimmed.length === 0) throw new TypeError('session/search query must not be empty')
  return boundSessionSearchQuery(trimmed)
}

function resolveSessionSearchLimit(rawLimit: unknown, maxLimit: unknown): number {
  let limit = boundSessionSearchLimit(rawLimit)
  if (typeof maxLimit === 'number' && Number.isFinite(maxLimit) && maxLimit >= 1) {
    limit = Math.min(limit, Math.floor(maxLimit))
  }
  return Math.max(1, limit)
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

interface RawSessionSearchOutcome {
  items: unknown[]
  indexing: boolean
}

/**
 * Run one search against a mounted provider: prefer `stream()` so the terminal `done`
 * frame's coverage/progress state distinguishes active indexing from settled/failed
 * gaps, falling back to `search()` for providers exposing only the unary collector.
 */
async function collectSessionSearch(service: Record<string, any>, query: Record<string, unknown>): Promise<RawSessionSearchOutcome> {
  if (typeof service.stream === 'function') {
    const iterator = service.stream(query, { preferContentExcerpt: true })
    if (iterator !== null && typeof iterator === 'object'
      && typeof (iterator as { [Symbol.asyncIterator]?: unknown })[Symbol.asyncIterator] === 'function') {
      const items: unknown[] = []
      let indexing = false
      let sawDone = false
      for await (const frame of iterator as AsyncIterable<unknown>) {
        if (frame === null || typeof frame !== 'object') continue
        const record = frame as Record<string, any>
        if (record.type === 'matches') {
          if (Array.isArray(record.items)) items.push(...record.items)
          continue
        }
        if (record.type === 'done') {
          sawDone = true
          const progress = record.progress !== null && typeof record.progress === 'object'
            ? record.progress as Record<string, unknown>
            : undefined
          const state = progress?.state
          indexing = record.complete === false && (state === 'indexing' || state === undefined)
          break
        }
      }
      if (!sawDone) throw new Error('session search stream ended without a done frame')
      return { items, indexing }
    }
  }
  if (typeof service.search !== 'function') throw new Error('session search service has no search method')
  const result = await service.search(query, { preferContentExcerpt: true })
  const record = result !== null && typeof result === 'object' ? result as Record<string, any> : undefined
  const items = Array.isArray(record?.items) ? record.items as unknown[] : []
  return { items, indexing: record?.complete === false }
}

function searchFieldOf(value: unknown): SessionSearchHit['field'] | undefined {
  return isSessionSearchField(value) ? value : undefined
}

function sanitizeSearchHits(rawItems: readonly unknown[], limit: number): SessionSearchHit[] {
  const hits: SessionSearchHit[] = []
  const seen = new Set<string>()
  for (const raw of rawItems) {
    if (hits.length >= limit) break
    if (raw === null || typeof raw !== 'object') continue
    const record = raw as Record<string, any>
    const rawId = typeof record.sessionId === 'string'
      ? record.sessionId
      : typeof record.session_id === 'string' ? record.session_id : undefined
    if (rawId === undefined) continue
    const sessionId = rawId.replace(SEARCH_SESSION_ID_CONTROL, '').trim()
    if (sessionId.length === 0 || seen.has(sessionId)) continue
    seen.add(sessionId)
    const match = record.match !== null && typeof record.match === 'object'
      ? record.match as Record<string, any>
      : Array.isArray(record.matches) && record.matches[0] !== null && typeof record.matches[0] === 'object'
        ? record.matches[0] as Record<string, any>
        : Array.isArray(record.snippets) && record.snippets[0] !== null && typeof record.snippets[0] === 'object'
          ? record.snippets[0] as Record<string, any>
          : undefined
    const field = searchFieldOf(match?.field ?? record.field)
    let snippetRaw: unknown = match?.snippet ?? match?.text
    if (typeof snippetRaw !== 'string') snippetRaw = record.snippet
    if (typeof snippetRaw !== 'string' && Array.isArray(record.snippets)) {
      const first = record.snippets[0]
      if (typeof first === 'string') snippetRaw = first
      else if (first !== null && typeof first === 'object') {
        const entry = first as Record<string, unknown>
        snippetRaw = entry.snippet ?? entry.text
      }
    }
    const title = sanitizeSessionSearchText(record.title, MAX_SESSION_SEARCH_TITLE_CHARS)
    const snippet = sanitizeSessionSearchText(snippetRaw, MAX_SESSION_SEARCH_SNIPPET_CHARS)
    const updatedAt = finiteNumber(record.updatedAt) ?? finiteNumber(match?.time) ?? finiteNumber(record.createdAt)
    const score = finiteNumber(record.score) ?? finiteNumber(match?.score)
    hits.push({
      sessionId,
      ...(title.length > 0 ? { title } : {}),
      ...(field === undefined ? {} : { field }),
      ...(snippet.length > 0 ? { snippet } : {}),
      ...(updatedAt === undefined ? {} : { updatedAt }),
      ...(score === undefined ? {} : { score }),
    })
  }
  return hits
}

/**
 * `session/search`: workspace-scoped full-text search through DSH's `ctx.sessionSearch`
 * (the SQLite provider mounted by `dsh-base` in 0.4.0-rc.1).
 *
 * - The query is trimmed, must be non-empty, and is capped at 200 UTF-16 code units.
 * - `limit` defaults to 25 and is capped at 50 (and by the provider's own `maxLimit`).
 * - `cwd` selects the workspace (falling back to `options.defaultCwd`, then the process
 *   launch directory) and is canonicalized like `session/list` so a symlinked checkout
 *   matches the real path stored on session headers.
 * - A cold/in-progress index returns its partial hits with `indexing: true` instead of
 *   throwing; a disabled, missing-persistence or failing provider degrades to an empty
 *   result. Only the bounded, sanitized `{ sessionId, title?, field?, snippet?,
 *   updatedAt?, score? }` rows leave the bridge — never raw transcript text.
 */
export async function searchSessions(
  sessionSearch: unknown,
  params: SessionSearchParams = {},
  options: SessionSearchQueryOptions = {},
): Promise<SessionSearchResult> {
  if (sessionSearch === undefined || sessionSearch === null) {
    throw new Error('session/search needs the sessionSearch service in this profile')
  }
  const service = sessionSearch as Record<string, any>
  if (typeof service.search !== 'function' && typeof service.stream !== 'function') {
    throw new Error('session/search needs the sessionSearch service in this profile')
  }
  const query = normalizeSessionSearchRequestQuery(params?.query)
  const resolvePath = options.resolvePath ?? canonicalPath
  const requestedCwd = typeof params?.cwd === 'string' && params.cwd.trim().length > 0
    ? params.cwd.trim()
    : typeof options.defaultCwd === 'string' && options.defaultCwd.trim().length > 0
      ? options.defaultCwd.trim()
      : process.cwd()
  const workspacePath = resolvePath(requestedCwd)
  let capabilities: Record<string, unknown> | undefined
  if (typeof service.capabilities === 'function') {
    try {
      const value = service.capabilities()
      if (value !== null && typeof value === 'object') capabilities = value as Record<string, unknown>
    } catch {
      return { hits: [], indexing: false }
    }
  }
  if (capabilities !== undefined && typeof capabilities.enabled === 'boolean' && !capabilities.enabled) {
    return { hits: [], indexing: false }
  }
  const limit = resolveSessionSearchLimit(params?.limit, capabilities?.maxLimit)
  const request = {
    query,
    scope: { kind: 'workspace' as const, paths: [workspacePath] },
    limit,
  }
  let outcome: RawSessionSearchOutcome
  try {
    outcome = await collectSessionSearch(service, request)
  } catch {
    return { hits: [], indexing: false }
  }
  return { hits: sanitizeSearchHits(outcome.items, limit), indexing: outcome.indexing }
}

/** What `session/delete` removed. */
export interface DeleteStoredSessionResult {
  deleted: true
  /** The requested session id. */
  sessionId: string
  /** Every id removed, root first (descendants included when the workspace registry deletes them). */
  deletedSessionIds: string[]
}

/** Host services and guards `session/delete` needs; injected so tests can fake them. */
export interface DeleteStoredSessionHost {
  /** `ctx.sessionPersistence` (`@deepseek-ai/dsh-session-persistence`). */
  sessionPersistence?: any
  /** `ctx.workspaceRegistry` (`@deepseek-ai/dsh-workspace`, 0.4.x workspace layers). */
  workspaceRegistry?: any
  sessionId: unknown
  /** Whether the bridge or host still holds the session live/open. */
  isLive?: (sessionId: string) => boolean
  /** Called once the deletion service confirms the ids removed. */
  onDeleted?: (sessionIds: readonly string[]) => void
}

function persistenceDeleteSupported(persistence: any): boolean {
  if (persistence === undefined || persistence === null) return false
  if (typeof persistence.capabilities === 'function') {
    const capabilities = persistence.capabilities()
    if (capabilities !== null && typeof capabilities === 'object'
      && typeof (capabilities as { then?: unknown }).then !== 'function') {
      return (capabilities as { delete?: unknown }).delete === true
    }
  }
  return typeof persistence.reserveDeletion === 'function'
}

/**
 * `session/delete`: permanently delete one stored session through the host's verified
 * DSH deletion API.
 *
 * Prefers `ctx.workspaceRegistry.deleteSession(sessionId)` when the workspace registry is
 * mounted (DSH 0.4.x): it also stops and removes subagent/side descendants and clears the
 * registry's headers/accounts/archive/pin sets, returning the deleted ids root first.
 * Otherwise falls back to `ctx.sessionPersistence.reserveDeletion(sessionId)` (0.4.x JSONL
 * persistence; `capabilities().delete: true`), deleting through the held reservation so the
 * write lock is released correctly on success and on failure. A currently live/open session
 * is refused before any deletion call, and unsupported persistence (0.3.x has neither API;
 * SQLite reports `delete: false`) fails with a clear error instead of touching files
 * directly.
 */
export async function deleteStoredSession(host: DeleteStoredSessionHost): Promise<DeleteStoredSessionResult> {
  const rawId = host.sessionId
  if (typeof rawId !== 'string' || rawId.trim().length === 0) {
    throw new TypeError('sessionId must be a non-empty string')
  }
  const sessionId = rawId.trim()
  if (host.isLive?.(sessionId) === true) {
    throw new Error(`cannot delete session ${sessionId}: it is live/open in this profile`)
  }
  const workspaceRegistry = host.workspaceRegistry
  const persistence = host.sessionPersistence
  let deletedSessionIds: string[] = []
  if (workspaceRegistry !== undefined && workspaceRegistry !== null
    && typeof workspaceRegistry.deleteSession === 'function') {
    if (persistence !== undefined && persistence !== null
      && typeof persistence.capabilities === 'function' && !persistenceDeleteSupported(persistence)) {
      throw new Error('session/delete needs a session persistence backend that supports deletion')
    }
    const returned = await workspaceRegistry.deleteSession(sessionId)
    const ids = Array.isArray(returned)
      ? returned.filter((id: unknown): id is string => typeof id === 'string' && id.length > 0)
      : []
    deletedSessionIds = ids.length > 0 ? [...new Set(ids)] : [sessionId]
  } else if (persistence !== undefined && persistence !== null
    && typeof persistence.reserveDeletion === 'function') {
    if (!persistenceDeleteSupported(persistence)) {
      throw new Error('session/delete needs a session persistence backend that supports deletion')
    }
    if (typeof persistence.stat === 'function') {
      const existing = await persistence.stat(sessionId)
      if (existing === undefined || existing === null) {
        throw new Error(`cannot delete session ${sessionId}: no such stored session`)
      }
    }
    const reservation = await persistence.reserveDeletion(sessionId)
    if (reservation === undefined || reservation === null || typeof reservation.delete !== 'function') {
      throw new Error('session persistence returned no deletion reservation')
    }
    try {
      await reservation.delete()
    } catch (error) {
      try { await reservation.release?.() } catch { /* best-effort release after a failed delete */ }
      throw error
    }
    deletedSessionIds = [sessionId]
  } else {
    throw new Error('session/delete needs the workspaceRegistry or sessionPersistence deletion service in this profile')
  }
  host.onDeleted?.(deletedSessionIds)
  return { deleted: true, sessionId, deletedSessionIds }
}
