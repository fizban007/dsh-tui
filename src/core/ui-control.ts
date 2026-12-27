/**
 * Pure validation and sanitization for the generic `dsh-tui/ui-control` reverse-RPC
 * contract. Shared by the bridge's `tuiControl` Cordis service, the controller's request
 * boundary and the interactive App handler so every side agrees on what is acceptable.
 */
import {
  MAX_UI_CONTROL_TEXT_BYTES,
  type TuiClientContext,
  type UiControlError,
  type UiControlInsertRequest,
  type UiControlRequest,
} from './bridge-contract.js'

export { MAX_UI_CONTROL_TEXT_BYTES } from './bridge-contract.js'

/** Normalize CRLF and lone CR newlines to LF. */
export function normalizeUiControlText(text: string): string {
  return text.replace(/\r\n?/g, '\n')
}

/** Whether normalized text carries any NUL, C0, ESC or C1 control other than LF/TAB. */
function hasUnsafeControlCharacters(text: string): boolean {
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index)
    if (code === 0x0a || code === 0x09) continue
    if (code < 0x20 || (code >= 0x7f && code <= 0x9f)) return true
  }
  return false
}

function invalidInput(detail: string): { ok: false; error: UiControlError } {
  return { ok: false, error: { ok: false, reason: 'invalid-input', detail } }
}

/**
 * Validate and normalize one insert request's text.
 *
 * Whitespace-only text is allowed for composer edits (insert/append/replace), but a
 * `submit: true` request needs non-whitespace text.
 */
export function validateUiControlText(
  value: unknown,
  submit = false,
): { ok: true; text: string } | { ok: false; error: UiControlError } {
  if (typeof value !== 'string') return invalidInput('text must be a string')
  const text = normalizeUiControlText(value)
  if (Buffer.byteLength(text, 'utf8') > MAX_UI_CONTROL_TEXT_BYTES) {
    return invalidInput(`text exceeds ${MAX_UI_CONTROL_TEXT_BYTES} UTF-8 bytes`)
  }
  if (hasUnsafeControlCharacters(text)) {
    return invalidInput('text contains an unsupported control character')
  }
  if (submit && text.trim().length === 0) {
    return invalidInput('text must not be empty when submit is true')
  }
  return { ok: true, text }
}

export type UiControlParseResult =
  | { ok: true; request: UiControlRequest }
  | { ok: false; error: UiControlError }

/** Validate an arbitrary reverse-RPC params object into the typed request union. */
export function parseUiControlRequest(params: unknown): UiControlParseResult {
  if (params === null || typeof params !== 'object' || Array.isArray(params)) {
    return invalidInput('params must be an object')
  }
  const raw = params as Record<string, unknown>
  if (raw.action === 'status') return { ok: true, request: { action: 'status' } }
  if (raw.action !== 'insert') return invalidInput('action must be "status" or "insert"')
  const mode = raw.mode
  if (mode !== undefined && mode !== 'insert' && mode !== 'append' && mode !== 'replace') {
    return invalidInput('mode must be "insert", "append" or "replace"')
  }
  for (const key of ['submit', 'queue', 'force'] as const) {
    if (raw[key] !== undefined && typeof raw[key] !== 'boolean') {
      return invalidInput(`${key} must be a boolean`)
    }
  }
  const submit = raw.submit === true
  const validated = validateUiControlText(raw.text, submit)
  if (!validated.ok) return validated
  const request: UiControlInsertRequest = {
    action: 'insert',
    text: validated.text,
    ...(mode === undefined ? {} : { mode }),
    ...(raw.submit === undefined ? {} : { submit: raw.submit as boolean }),
    ...(raw.queue === undefined ? {} : { queue: raw.queue as boolean }),
    ...(raw.force === undefined ? {} : { force: raw.force as boolean }),
  }
  return { ok: true, request }
}

const OSC_SEQUENCE = /(?:\u001B\]|\u009D)[\s\S]*?(?:\u0007|\u001B\\|\u009C|$)/gu
const CSI_SEQUENCE = /(?:\u001B\[|\u009B)[0-?]*[ -/]*[@-~]/gu
const ESC_SEQUENCE = /\u001B[@-_]/gu
const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f]/gu

/** Bounded single-line client metadata string (ANSI/control-stripped and whitespace-folded). */
function sanitizeClientString(value: unknown, max: number): string | undefined {
  if (typeof value !== 'string') return undefined
  const cleaned = value
    .replace(OSC_SEQUENCE, ' ')
    .replace(CSI_SEQUENCE, ' ')
    .replace(ESC_SEQUENCE, ' ')
    .replace(CONTROL_CHARS, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  if (cleaned.length === 0) return undefined
  return cleaned.length > max ? cleaned.slice(0, max).trimEnd() : cleaned
}

function sanitizeClientTty(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const tty = value.trim()
  if (tty.length === 0 || tty.length > 200) return undefined
  if (/[\u0000-\u001f\u007f-\u009f]/.test(tty)) return undefined
  if (tty.startsWith('/dev/')) {
    if (!/^\/dev\/[A-Za-z0-9._/-]+$/.test(tty)) return undefined
    if (tty.split('/').includes('..')) return undefined
    return tty
  }
  if (tty.startsWith('/')) return undefined
  // A clean non-path tty label such as `pts/3`, `tty1` or `console`.
  if (!/^[A-Za-z0-9._:-]+(?:\/[A-Za-z0-9._-]+)*$/.test(tty)) return undefined
  return tty
}

/**
 * Sanitize an untrusted `clientContext` handshake value: bounded profile, positive safe
 * integer pid, and a `/dev/...` path or clean tty label. Invalid fields are omitted.
 */
export function sanitizeTuiClientContext(raw: unknown): TuiClientContext {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return {}
  const value = raw as Record<string, unknown>
  const context: TuiClientContext = {}
  if (typeof value.pid === 'number' && Number.isSafeInteger(value.pid) && value.pid > 0) {
    context.pid = value.pid
  }
  const profile = sanitizeClientString(value.profile, 120)
  if (profile !== undefined) context.profile = profile
  const tty = sanitizeClientTty(value.tty)
  if (tty !== undefined) context.tty = tty
  return context
}
