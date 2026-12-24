/**
 * `session/list` ordering and detail extraction, kept pure so the ranking can be
 * tested without a persistence backend.
 *
 * `session/list` callers limit the result — `-c` asks for `limit: 1`, the resume
 * picker lists the newest page — and a session's *activity* is the time of its
 * newest persisted event, not the time it was created. Ranking by `createdAt`
 * first handed back the newest *created* session even when an older one had been
 * used more recently.
 */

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
 * `session/list`: the `limit` most recently active sessions whose header matches the
 * working-directory filter, with titles and previews from their logs.
 *
 * Every candidate is read before the page is taken — the activity ranking needs the
 * newest event time — so a `limit: 1` request (`-c`) continues the session that was
 * used last rather than the one created last.
 */
export async function listSessionsFrom(
  persistence: SessionPersistenceLike,
  live: { has(id: string): boolean },
  params: SessionQuery = {},
  resolvePath: (value: string) => string = value => value,
): Promise<{ sessions: ListedSession[]; total: number }> {
  const listed = await persistence.list({})
  const cwdFilter = typeof params.cwd === 'string' ? resolvePath(params.cwd) : undefined
  const limit = typeof params.limit === 'number' && params.limit > 0 ? Math.floor(params.limit) : DEFAULT_LIMIT
  const sessions: ListedSession[] = []
  for (const snapshot of listed) {
    const header = snapshot?.header
    if (header === undefined || header.origin === 'subagent') continue
    if (typeof header.cwd !== 'string' || !header.cwd.startsWith('/')) continue
    if (cwdFilter !== undefined && resolvePath(header.cwd) !== cwdFilter) continue
    sessions.push({ sessionId: header.id, cwd: header.cwd, createdAt: header.createdAt ?? 0, live: live.has(header.id) })
  }
  for (const session of sessions) {
    try {
      const handle = await persistence.open(session.sessionId, 'read')
      try {
        const result = await handle.read()
        const detail = summarizeSessionEvents(Array.isArray(result?.events) ? result.events : [], session.createdAt)
        session.updatedAt = detail.updatedAt
        if (detail.title !== undefined) session.title = detail.title
        if (detail.preview !== undefined) session.preview = detail.preview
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
 * (the newest event time, never earlier than creation), the first `session/title`
 * and the first user-message preview.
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
    if (title === undefined && event?.type === 'session/title' && typeof event.data?.title === 'string' && event.data.title.trim().length > 0) {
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
