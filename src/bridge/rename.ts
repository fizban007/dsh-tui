/**
 * `session/rename`: validate and append a user-owned session title through DSH's real
 * `SessionTitleService.rename(session, title)` (the service behind `/rename` in the
 * Desktop API), then flush the live session so the event reaches storage immediately.
 *
 * DSH 0.3.x and 0.4.0-rc.1 both mount `@deepseek-ai/dsh-session-title` as `ctx.sessionTitle`;
 * its `rename()` normalizes the title, appends a `session/title` event with the `user`
 * source (which pins it against automatic generation), and updates the folded title
 * projection. The title is stored in the session log — there is no separate metadata file
 * to update — so `session/list`, `/resume`, `/sessions` and `--resume <title>` all read the
 * renamed title through the same event fold.
 */

/** Longest accepted title in Unicode code points; DSH may truncate further to its byte budget. */
export const MAX_SESSION_TITLE_CHARS = 120

/** Operating-system-command escape sequences, including unterminated tails. */
const OSC_SEQUENCE = /(?:\u001B\]|\u009D)(?:(?!\u0007|\u001B\\)[\s\S])*(?:\u0007|\u001B\\|$)/gu
/** Control-sequence-introducer escapes such as SGR color codes. */
const CSI_SEQUENCE = /(?:\u001B\[|\u009B)[0-?]*[ -/]*[@-~]/gu
/** Remaining two-byte ESC control sequences. */
const ESC_SEQUENCE = /\u001B[@-_]/gu
/** Non-whitespace C0/C1 controls (tab/newline are collapsed by the whitespace pass below). */
const CONTROL_CHARACTER = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/gu
/** Directional, zero-width and BOM controls that could make a displayed title deceptive. */
const DIRECTIONAL_CONTROL = /[\u200B\u200E\u200F\u202A-\u202E\u2060-\u2064\u2066-\u206F\uFEFF]/gu

/**
 * Sanitize one untrusted title into a terminal-safe single line within the character
 * budget, or `undefined` when nothing visible remains.
 */
export function normalizeSessionTitle(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined
  const clean = raw
    .replace(OSC_SEQUENCE, '')
    .replace(CSI_SEQUENCE, '')
    .replace(ESC_SEQUENCE, '')
    .replace(CONTROL_CHARACTER, '')
    .replace(DIRECTIONAL_CONTROL, '')
    .replace(/\s+/gu, ' ')
    .trim()
  if (clean.length === 0) return undefined
  if (clean.length > MAX_SESSION_TITLE_CHARS) {
    let cut = clean.slice(0, MAX_SESSION_TITLE_CHARS)
    const last = cut.charCodeAt(cut.length - 1)
    if (last >= 0xd800 && last <= 0xdbff) cut = cut.slice(0, -1)
    return cut.trimEnd() || undefined
  }
  return clean
}

/** What the bridge-side rename helper needs; injected so it is testable without Cordis. */
export interface RenameSessionHost {
  /** `ctx.sessionTitle` (`@deepseek-ai/dsh-session-title`). */
  sessionTitle?: any
  /** `ctx.sessions` (the session store whose `flush()` is the durability barrier). */
  sessions?: any
  sessionId: unknown
  title: unknown
  /** Resolve the live session for `sessionId`, provisioning it when needed. */
  sessionFor(sessionId: string): Promise<any> | any
  /** Called after a successful rename (the bridge clears the listing detail cache). */
  onRenamed?: (sessionId: string) => void
}

/**
 * Validate and apply one rename request.
 *
 * @throws TypeError for a missing session id or empty title
 * @throws Error when the `sessionTitle` service is absent or the rename/flush fails
 */
export async function renameSessionTitle(host: RenameSessionHost): Promise<{ title: string }> {
  const sessionId = host.sessionId
  if (typeof sessionId !== 'string' || sessionId.length === 0) {
    throw new TypeError('sessionId must be a non-empty string')
  }
  const sessionTitle = host.sessionTitle
  if (sessionTitle === undefined || sessionTitle === null || typeof sessionTitle.rename !== 'function') {
    throw new Error('session/rename needs the sessionTitle service in this profile')
  }
  const title = normalizeSessionTitle(host.title)
  if (title === undefined) throw new TypeError('session/rename needs a non-empty title')
  const session = await Promise.resolve(host.sessionFor(sessionId))
  if (session === undefined || session === null) throw new Error('session/rename requires a live session')
  const accepted = sessionTitle.rename(session, title)
  const renamed = typeof accepted?.title === 'string' && accepted.title.trim().length > 0
    ? accepted.title.trim()
    : title
  if (host.sessions !== undefined && host.sessions !== null && typeof host.sessions.flush === 'function') {
    try {
      await Promise.resolve(host.sessions.flush(session))
    } catch (error) {
      throw new Error(`session/rename failed to persist title: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  host.onRenamed?.(sessionId)
  return { title: renamed }
}
