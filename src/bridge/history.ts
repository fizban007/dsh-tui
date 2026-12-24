/**
 * `session/history` paging, kept pure so the windows can be tested without a
 * persistence backend.
 *
 * The reply is a *window* over the persisted log plus the log's total length, so a
 * client can walk a whole session instead of taking one slice from the end (a
 * single slice that starts mid-turn loses the session title and the preset
 * selection that live at the head of the log).
 *
 * Cursors are indices into the log — the same units `SessionHandle.read` takes as
 * its offset. `before` is the *exclusive end* of the page, so passing a page's
 * `nextCursor` walks one page older; `offset` is the start of a forward window.
 * Indices do not move when events are appended, so a cursor taken from one page
 * still names the same events after the session grew.
 *
 * A backend that reports its event count (`stat().eventCount`) is read window by
 * window. One that cannot — the jsonl store, which `dsh-base` mounts — is read
 * whole, and the bridge keeps that log in a bounded cache (`createHistoryLogCache`)
 * so the rest of a resume walk slices it instead of re-reading the file per page.
 */

/** The `session/history` request parameters the bridge honours. */
export interface HistoryQuery {
  sessionId?: unknown
  /** Maximum events in the page (default 500). */
  limit?: unknown
  /** Cursor: exclusive end index of the page (walking toward the start of the log). */
  before?: unknown
  /** Start index of a forward window, used when `before` is absent. */
  offset?: unknown
}

export interface HistoryReadResult {
  events?: readonly unknown[]
}

/** The slice of a session handle that reading history needs. */
export interface HistoryHandleLike {
  readonly header?: unknown
  read(offset?: number, length?: number): Promise<HistoryReadResult>
  close(): Promise<void>
}

/** The slice of `sessionPersistence` that reading history needs. */
export interface HistoryPersistenceLike {
  open(id: string, access: 'read'): Promise<HistoryHandleLike>
  /** Optional: a backend that reports the log length from metadata avoids a full read. */
  stat?(id: string): Promise<{ eventCount?: number } | undefined>
}

export interface HistoryPage {
  sessionId: string
  header: unknown
  total: number
  events: unknown[]
  /** Pass as `before` for the next older page; `null` once the page reaches the start. */
  nextCursor: number | null
}

/** One session's whole log, as read once from a backend that cannot report its length. */
export interface CachedHistoryLog {
  events: unknown[]
  total: number
}

/**
 * A bounded, per-session cache of logs read from a backend without an event count
 * (the jsonl store's `stat()` carries no `eventCount`). The first — newest — page
 * reads the log; every older page of the same walk slices the cached array instead
 * of reading the file again, so a resume costs one read rather than one per page.
 */
export interface HistoryLogCache {
  get(sessionId: string): CachedHistoryLog | undefined
  set(sessionId: string, log: CachedHistoryLog): void
  delete(sessionId: string): void
  readonly size: number
}

const DEFAULT_LIMIT = 500
/** Sessions kept in a {@link HistoryLogCache}; bigger than a walk's worth of sessions. */
const DEFAULT_CACHE_ENTRIES = 8

/** A fresh log cache for {@link readSessionHistory}; least recently used is evicted. */
export function createHistoryLogCache(maxEntries: number = DEFAULT_CACHE_ENTRIES): HistoryLogCache {
  const entries = new Map<string, CachedHistoryLog>()
  const limit = Math.max(1, Math.floor(maxEntries))
  return {
    get(sessionId) {
      const hit = entries.get(sessionId)
      if (hit === undefined) return undefined
      // Re-insert so a session being walked stays the most recently used entry.
      entries.delete(sessionId)
      entries.set(sessionId, hit)
      return hit
    },
    set(sessionId, log) {
      entries.delete(sessionId)
      entries.set(sessionId, log)
      while (entries.size > limit) {
        const oldest = entries.keys().next().value
        if (oldest === undefined) break
        entries.delete(oldest)
      }
    },
    delete(sessionId) {
      entries.delete(sessionId)
    },
    get size() {
      return entries.size
    },
  }
}

function indexParam(value: unknown, name: string): number | undefined {
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'number' || !Number.isFinite(value)) throw new TypeError(`${name} must be a non-negative integer`)
  const index = Math.floor(value)
  if (index < 0) throw new TypeError(`${name} must be a non-negative integer`)
  return index
}

/** The `[start, end)` window a request asks for, clamped to the log. */
function pageWindow(total: number, limit: number, before: number | undefined, offset: number | undefined): [number, number] {
  if (before !== undefined) {
    const end = Math.min(before, total)
    return [Math.max(0, end - limit), end]
  }
  if (offset !== undefined) {
    const start = Math.min(offset, total)
    return [start, Math.min(total, start + limit)]
  }
  return [Math.max(0, total - limit), total]
}

/** The log length when the backend can report it from metadata, else `undefined`. */
async function knownEventCount(persistence: HistoryPersistenceLike, sessionId: string): Promise<number | undefined> {
  if (typeof persistence.stat !== 'function') return undefined
  try {
    const snapshot = await persistence.stat(sessionId)
    const count = snapshot?.eventCount
    if (typeof count !== 'number' || !Number.isFinite(count) || count < 0) return undefined
    return Math.floor(count)
  } catch {
    return undefined
  }
}

/**
 * `session/history`: one page of a session's persisted log plus the header and the
 * total event count.
 *
 * Without `before`/`offset` the page is the newest `limit` events — what a plain
 * `{ sessionId, limit }` caller has always received — and `nextCursor` is the
 * `before` value that asks for the page before it. `nextCursor` is `null` when the
 * page already reaches the start of the log, so a walk terminates without guessing.
 *
 * A backend that reports its event count is asked for the window only. One that
 * cannot (the jsonl store) is read whole for the newest page and the log is kept in
 * `cache`, so every older page of the walk slices the cached array instead of
 * reading the file again — the newest page always re-reads, so a session that grew
 * since the last walk is picked up.
 */
export async function readSessionHistory(
  persistence: HistoryPersistenceLike,
  params: HistoryQuery = {},
  cache?: HistoryLogCache,
): Promise<HistoryPage> {
  const sessionId = params.sessionId
  if (typeof sessionId !== 'string' || sessionId.length === 0) throw new TypeError('sessionId must be a non-empty string')
  const limit = typeof params.limit === 'number' && params.limit > 0 ? Math.floor(params.limit) : DEFAULT_LIMIT
  const before = indexParam(params.before, 'before')
  const offset = indexParam(params.offset, 'offset')
  // No cursor means the newest page: the one request that has to see a grown log.
  const newestPage = before === undefined && offset === undefined
  const handle = await persistence.open(sessionId, 'read')
  try {
    const known = await knownEventCount(persistence, sessionId)
    if (known === undefined) {
      // The backend cannot report its length from metadata. An older page of a walk
      // that already read the log slices what it read instead of reading again.
      const cached = newestPage ? undefined : cache?.get(sessionId)
      if (cached !== undefined) {
        const [start, end] = pageWindow(cached.total, limit, before, offset)
        return {
          sessionId,
          header: handle.header,
          total: cached.total,
          events: cached.events.slice(start, end),
          nextCursor: start > 0 ? start : null,
        }
      }
      // One read gives both the total and the page, and answers the rest of the walk.
      const result = await handle.read()
      const all = Array.isArray(result?.events) ? [...result.events] : []
      cache?.set(sessionId, { events: all, total: all.length })
      const [start, end] = pageWindow(all.length, limit, before, offset)
      return {
        sessionId,
        header: handle.header,
        total: all.length,
        events: all.slice(start, end),
        nextCursor: start > 0 ? start : null,
      }
    }
    const [start, end] = pageWindow(known, limit, before, offset)
    const result = await handle.read(start, end - start)
    return {
      sessionId,
      header: handle.header,
      total: known,
      events: Array.isArray(result?.events) ? [...result.events] : [],
      nextCursor: start > 0 ? start : null,
    }
  } finally {
    try { await handle.close() } catch { /* already closed */ }
  }
}
