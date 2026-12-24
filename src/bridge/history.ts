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

const DEFAULT_LIMIT = 500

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
 */
export async function readSessionHistory(
  persistence: HistoryPersistenceLike,
  params: HistoryQuery = {},
): Promise<HistoryPage> {
  const sessionId = params.sessionId
  if (typeof sessionId !== 'string' || sessionId.length === 0) throw new TypeError('sessionId must be a non-empty string')
  const limit = typeof params.limit === 'number' && params.limit > 0 ? Math.floor(params.limit) : DEFAULT_LIMIT
  const before = indexParam(params.before, 'before')
  const offset = indexParam(params.offset, 'offset')
  const handle = await persistence.open(sessionId, 'read')
  try {
    const known = await knownEventCount(persistence, sessionId)
    if (known === undefined) {
      // The backend cannot report its length from metadata, so one read gives both
      // the total and the page.
      const result = await handle.read()
      const all = Array.isArray(result?.events) ? [...result.events] : []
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
