/**
 * `session/fork`: create a seeded child session from a stored session's log.
 *
 * `/fork` saves an independent forked session at the current point (`origin:
 * 'side'`), `/rewind [n]` forks at an earlier event to retract everything after it
 * (`origin: 'rewind'`). The dsh `sessionData` service does the work: a stored
 * session is opened for reading, its `fork(childId, { at, meta })` builds the
 * seeded child header and log (prefix `[0..at]`, the `session/end-seed` marker, and
 * forked turn closers when `at` falls inside an open turn) and creates it through
 * storage, so the child is a normal persisted session the TUI can `session/resume`.
 *
 * The fork point `at` is an inclusive event index in the session log — the same
 * unit `session/history` pages by. Omitted, it is the newest event of the log.
 *
 * The child data owns the stored session's write handle until it is released:
 * `flush()` writes anything buffered after creation (our optional title event),
 * then `close()` releases the handle so a later `session/resume` can take it.
 */

import { randomUUID } from 'node:crypto'

/** The `session/fork` request parameters the bridge honours. */
export interface ForkQuery {
  sessionId?: unknown
  /** Inclusive fork point (event index); defaults to the newest event of the log. */
  at?: unknown
  /** Child header origin: `'side'` for `/fork` (default), `'rewind'` for `/rewind`. */
  origin?: unknown
  /** Optional title for the forked session (`/fork [name]`). */
  name?: unknown
}

/** The slice of a fork child's writable data that naming and release need. */
export interface ForkChildLike {
  /** Number of events the child holds so far: the seq the next appended event takes. */
  readonly seq?: number
  append?(events: readonly unknown[]): void
  flush?(): Promise<void>
  /** Release the write handle; idempotent. */
  close?(): Promise<void>
}

/** The slice of a stored session's read-only data that forking needs. */
export interface ForkSourceLike {
  readonly header?: { cwd?: unknown }
  /** Number of events in the log: an inclusive fork point is `< seq`. */
  readonly seq?: number
  fork(childId: string, options: { at: number; meta?: Record<string, unknown> }): Promise<ForkChildLike>
}

/** The slice of the `sessionData` service the bridge uses to fork. */
export interface SessionDataServiceLike {
  open(id: string, options: { mode: 'read' }): Promise<ForkSourceLike>
}

export interface ForkResult {
  /** The new child session's id. */
  sessionId: string
  /** Inclusive fork point the child inherited (`[0..at]`). */
  at: number
  /** The title written into the child, present only when a name was given and accepted. */
  title?: string
}

/** Longest title kept from a fork name; the session-title service's own budget is bytes-based. */
const MAX_TITLE_CHARS = 100

/** The origins a fork may carry; anything else is treated as a plain side fork. */
const FORK_ORIGINS = new Set(['side', 'rewind'])

function indexParam(value: unknown): number | undefined {
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'number' || !Number.isFinite(value)) throw new TypeError('at must be a non-negative integer')
  const index = Math.floor(value)
  if (index < 0) throw new TypeError('at must be a non-negative integer')
  return index
}

function originParam(value: unknown): 'side' | 'rewind' {
  return typeof value === 'string' && FORK_ORIGINS.has(value) ? (value as 'side' | 'rewind') : 'side'
}

/** A fork name as a one-line session title, or `undefined` when it has no visible text. */
function forkTitle(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const one = value.replace(/\s+/g, ' ').trim()
  if (one.length === 0) return undefined
  return one.length > MAX_TITLE_CHARS ? one.slice(0, MAX_TITLE_CHARS - 1).trimEnd() + '…' : one
}

/** The newest event index of a read snapshot: `seq` counts the log's events. */
function newestEventIndex(source: ForkSourceLike): number | undefined {
  if (typeof source.seq !== 'number' || !Number.isFinite(source.seq)) return undefined
  const count = Math.floor(source.seq)
  return count > 0 ? count - 1 : undefined
}

/**
 * A bad fork point surfaces from `sessionData` as a `SessionForkError` with code
 * `INVALID_BOUNDARY`; name the session and the event index in a message a user can
 * act on instead of the internal "child of source" wording.
 */
function forkBoundaryError(error: unknown, sessionId: string, at: number): Error {
  const code = (error as { code?: unknown } | undefined)?.code
  const detail = error instanceof Error ? error.message : String(error)
  const clean = new Error(`fork point ${at} is not an event of session ${sessionId} (${detail})`)
  clean.cause = error
  if (typeof code === 'string') (clean as { code?: string }).code = code
  return clean
}

/**
 * Write a `session/title` event with the `user` source into the fork child, the same
 * event the session-title service appends for an explicit rename (`rename()`): it
 * pins the title, so later automatic generation leaves the name alone.
 *
 * @returns the title written.
 * @throws when the child data cannot be written to — a name was asked for, so a
 *   silently unnamed fork would be a lie.
 */
function appendTitle(child: ForkChildLike, title: string): string {
  const seq = typeof child.seq === 'number' && Number.isFinite(child.seq) ? Math.floor(child.seq) : undefined
  if (seq === undefined || typeof child.append !== 'function') {
    throw new Error('the forked session was created but could not be named (its data cannot be appended to)')
  }
  const event = Object.freeze({
    type: 'session/title',
    seq,
    time: Date.now(),
    data: Object.freeze({ title, messageSeqs: Object.freeze([]), source: Object.freeze({ kind: 'user' }) }),
  })
  child.append(Object.freeze([event]))
  return title
}

/**
 * `session/fork`: fork a stored session at `at` (default: its newest event) into a
 * new child session.
 *
 * The child is created through storage and its write handle is released before the
 * call resolves, so a `session/resume` of the returned id can take ownership. A
 * `name` becomes the child's `session/title` event (user source).
 *
 * @param sessionData the `sessionData` service.
 * @param params request parameters; `sessionId` is required.
 * @param options `childId` overrides the generated id (tests); `newId` is the
 *   default generator.
 * @returns the child's id, the fork point and the title when one was written.
 */
export async function forkStoredSession(
  sessionData: SessionDataServiceLike,
  params: ForkQuery = {},
  options: { newId?: () => string } = {},
): Promise<ForkResult> {
  const sessionId = params.sessionId
  if (typeof sessionId !== 'string' || sessionId.length === 0) throw new TypeError('sessionId must be a non-empty string')
  const requestedAt = indexParam(params.at)
  const origin = originParam(params.origin)
  const title = forkTitle(params.name)
  const source = await sessionData.open(sessionId, { mode: 'read' })
  const at = requestedAt ?? newestEventIndex(source)
  if (at === undefined) throw new Error(`session ${sessionId} has no events to fork yet`)
  const childId = (options.newId ?? randomUUID)()
  const cwd = typeof source.header?.cwd === 'string' && source.header.cwd.length > 0 ? source.header.cwd : undefined
  let child: ForkChildLike
  try {
    child = await source.fork(childId, {
      at,
      meta: {
        parentSession: sessionId,
        origin,
        ...(cwd === undefined ? {} : { cwd }),
      },
    })
  } catch (error) {
    const code = (error as { code?: unknown } | undefined)?.code
    if (code === 'INVALID_BOUNDARY') throw forkBoundaryError(error, sessionId, at)
    throw error
  }
  let written: string | undefined
  try {
    if (title !== undefined) written = appendTitle(child, title)
    // `flush()` sends what storage has not received yet (for a fork: the events
    // buffered after creation, i.e. our title); `close()` releases the write handle
    // so a resume of the new session can own it.
    await child.flush?.()
  } finally {
    await child.close?.()
  }
  return { sessionId: childId, at, ...(written === undefined ? {} : { title: written }) }
}
