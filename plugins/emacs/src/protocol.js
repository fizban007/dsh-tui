/**
 * NDJSON request handling for the Emacs TUI bridge.
 *
 * The bridge owns its validation so a malformed local request is rejected with a
 * stable code before it reaches the generic Cordis `tuiControl` service. Text rules
 * mirror the bridge's `dsh-tui/ui-control` contract: LF line endings, a 256 KiB
 * UTF-8 cap, no NUL/C0/C1 controls other than tab/LF, and no empty submissions.
 */
import { realpathSync } from 'node:fs'

export const PROTOCOL_VERSION = 1
export const MAX_LINE_BYTES = 512 * 1024
export const MAX_TEXT_BYTES = 256 * 1024
export const IDLE_TIMEOUT_MS = 15_000
export const REQUEST_TIMEOUT_MS = 10_000

export const LINE_TOO_LARGE_RESPONSE = Object.freeze({
  ok: false,
  code: 'text-too-large',
  error: 'request exceeds 512 KiB limit',
})

export const REQUEST_TIMEOUT_RESPONSE = Object.freeze({
  ok: false,
  code: 'internal-error',
  error: 'request timed out',
})

function nonEmptyString(value) {
  return typeof value === 'string' && value.length > 0
}

function invalidRequest(error) {
  return { ok: false, code: 'invalid-request', error }
}

function internalError(error) {
  const detail = error instanceof Error ? error.message : String(error ?? '')
  return { ok: false, code: 'internal-error', error: detail.length > 0 ? detail : 'internal error' }
}

/** Extract a valid client request id: only strings and finite numbers are echoed. */
export function requestIdOf(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined
  if (!Object.hasOwn(value, 'id')) return undefined
  const id = value.id
  if (typeof id === 'string') return id
  if (typeof id === 'number' && Number.isFinite(id)) return id
  return undefined
}

export function withRequestId(response, id) {
  if (id === undefined) return response
  return { ...response, id }
}

function normalizeText(text) {
  return text.replace(/\r\n?/g, '\n')
}

function hasUnsafeControlCharacters(text) {
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index)
    if (code === 0x0a || code === 0x09) continue
    if (code < 0x20 || (code >= 0x7f && code <= 0x9f)) return true
  }
  return false
}

/**
 * Validate and grade an insert request. Failure codes already distinguish a
 * too-large text from a structural/shape error.
 */
export function validateInsertRequest(raw) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, code: 'invalid-request', error: 'request must be a JSON object' }
  }
  if (typeof raw.text !== 'string') {
    return { ok: false, code: 'invalid-request', error: 'text must be a string' }
  }
  const mode = raw.mode
  if (mode !== undefined && mode !== 'insert' && mode !== 'append' && mode !== 'replace') {
    return { ok: false, code: 'invalid-request', error: 'mode must be "insert", "append" or "replace"' }
  }
  for (const key of ['submit', 'queue', 'force']) {
    if (raw[key] !== undefined && typeof raw[key] !== 'boolean') {
      return { ok: false, code: 'invalid-request', error: `${key} must be a boolean` }
    }
  }
  const text = normalizeText(raw.text)
  if (Buffer.byteLength(text, 'utf8') > MAX_TEXT_BYTES) {
    return { ok: false, code: 'text-too-large', error: `text exceeds ${MAX_TEXT_BYTES} UTF-8 bytes` }
  }
  if (hasUnsafeControlCharacters(text)) {
    return { ok: false, code: 'invalid-request', error: 'text contains an unsupported control character' }
  }
  if (raw.submit === true && text.trim().length === 0) {
    return { ok: false, code: 'invalid-request', error: 'text must not be empty when submit is true' }
  }
  return {
    ok: true,
    request: {
      text,
      ...(mode === undefined ? {} : { mode }),
      ...(raw.submit === undefined ? {} : { submit: raw.submit }),
      ...(raw.queue === undefined ? {} : { queue: raw.queue }),
      ...(raw.force === undefined ? {} : { force: raw.force }),
    },
  }
}

/** Translate one failed `tuiControl` response into a stable Emacs-facing error. */
export function mapTuiError(response) {
  const reason = response?.reason
  const detail = nonEmptyString(response?.detail) ? response.detail : undefined
  switch (reason) {
    case 'ui-blocked': {
      const blocker = nonEmptyString(response?.modalKind) ? response.modalKind : null
      return {
        ok: false,
        code: 'ui-blocked',
        blocker,
        error: blocker === null ? 'TUI input is blocked' : `TUI input is blocked by ${blocker}`,
      }
    }
    case 'ui-not-ready':
      return { ok: false, code: 'not-ready', error: detail ?? 'TUI is not ready' }
    case 'switching':
      return { ok: false, code: 'switching', error: detail ?? 'TUI is switching sessions' }
    case 'connecting':
      return { ok: false, code: 'connecting', error: detail ?? 'TUI is connecting' }
    case 'draft-non-empty':
      return { ok: false, code: 'draft-non-empty', error: detail ?? 'composer already contains draft text' }
    case 'invalid-input': {
      if (detail !== undefined && /(?:exceeds|too large|bytes)/i.test(detail)) {
        return { ok: false, code: 'text-too-large', error: detail }
      }
      return invalidRequest(detail ?? 'invalid input')
    }
    default:
      return {
        ok: false,
        code: 'internal-error',
        error: detail ?? `unexpected tuiControl error: ${String(reason ?? 'unknown')}`,
      }
  }
}

function mapInsertResponse(response) {
  if (response === null || typeof response !== 'object' || Array.isArray(response)) {
    return { ok: false, code: 'internal-error', error: 'invalid tuiControl insert response' }
  }
  if (response.ok === true) {
    return {
      ok: true,
      applied: response.applied,
      submitted: response.submitted === true,
      queued: response.queued === true,
      draftLength: typeof response.draftLength === 'number' && Number.isFinite(response.draftLength)
        ? response.draftLength
        : 0,
      ...(response.reason === undefined ? {} : { reason: response.reason }),
      ...(typeof response.folded === 'boolean' ? { folded: response.folded } : {}),
    }
  }
  return mapTuiError(response)
}

function canonicalLiveCwd(candidate) {
  if (!nonEmptyString(candidate)) return undefined
  try {
    return realpathSync(candidate)
  } catch {
    return candidate
  }
}

function mapStatusResponse(live, instance) {
  if (live === null || typeof live !== 'object' || Array.isArray(live)) {
    return { ok: false, code: 'internal-error', error: 'invalid tuiControl status response' }
  }
  if (live.ok !== true) return mapTuiError(live)

  const liveCwd = canonicalLiveCwd(live.cwd) ?? instance.cwd
  const profile = nonEmptyString(live.profile) ? live.profile : instance.profile
  const sessionId = nonEmptyString(live.sessionId) ? live.sessionId : undefined
  const title = nonEmptyString(live.title) ? live.title : undefined
  return {
    ok: true,
    version: PROTOCOL_VERSION,
    pid: instance.pid,
    dshPid: instance.dshPid,
    ...(nonEmptyString(instance.tty) ? { tty: instance.tty } : {}),
    ...(nonEmptyString(profile) ? { profile } : {}),
    cwd: liveCwd,
    ...(sessionId === undefined ? {} : { sessionId }),
    ...(title === undefined ? {} : { title }),
    state: typeof live.state === 'string' ? live.state : 'idle',
    busy: live.busy === true,
    blocker: nonEmptyString(live.modalKind) ? live.modalKind : null,
    draftLength: typeof live.draftLength === 'number' && Number.isFinite(live.draftLength)
      ? live.draftLength
      : 0,
  }
}

async function dispatchCore(parsed, context, signal) {
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return invalidRequest('request must be a JSON object')
  }
  const op = parsed.op
  if (typeof op !== 'string') return invalidRequest('op must be a string')
  const instance = context?.instance ?? {}
  const tuiControl = context?.tuiControl

  if (op === 'ping') {
    return {
      ok: true,
      version: PROTOCOL_VERSION,
      pid: instance.pid,
      dshPid: instance.dshPid,
    }
  }

  if (op === 'status') {
    if (tuiControl === undefined || typeof tuiControl.status !== 'function') {
      return { ok: false, code: 'not-ready', error: 'tuiControl service is not available' }
    }
    const live = await tuiControl.status(signal)
    return mapStatusResponse(live, instance)
  }

  if (op === 'insert') {
    const validated = validateInsertRequest(parsed)
    if (!validated.ok) return validated
    if (tuiControl === undefined || typeof tuiControl.insert !== 'function') {
      return { ok: false, code: 'not-ready', error: 'tuiControl service is not available' }
    }
    const response = await tuiControl.insert(validated.request, signal)
    return mapInsertResponse(response)
  }

  return invalidRequest(`unknown op: ${op}`)
}

/**
 * Handle one parsed JSON value, echoing a valid request id on every reply.
 * Never throws: malformed operations and unexpected failures become JSON replies.
 */
export async function dispatchRequest(parsed, context, signal) {
  const id = requestIdOf(parsed)
  let reply
  try {
    reply = await dispatchCore(parsed, context, signal)
  } catch (error) {
    reply = signal?.aborted ? { ...REQUEST_TIMEOUT_RESPONSE } : internalError(error)
  }
  return withRequestId(reply, id)
}
