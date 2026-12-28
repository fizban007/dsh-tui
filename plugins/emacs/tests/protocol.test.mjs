import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  LINE_TOO_LARGE_RESPONSE,
  MAX_LINE_BYTES,
  MAX_TEXT_BYTES,
  REQUEST_TIMEOUT_RESPONSE,
  dispatchRequest,
  mapTuiError,
  requestIdOf,
  validateInsertRequest,
  withRequestId,
} from '../src/protocol.js'
import { fakeTuiControl } from './helpers.mjs'

describe('protocol constants and id echo', () => {
  it('uses the documented line, text and timeout limits', () => {
    assert.equal(MAX_LINE_BYTES, 512 * 1024)
    assert.equal(MAX_TEXT_BYTES, 256 * 1024)
    assert.deepEqual(LINE_TOO_LARGE_RESPONSE, {
      ok: false,
      code: 'text-too-large',
      error: 'request exceeds 512 KiB limit',
    })
    assert.deepEqual(REQUEST_TIMEOUT_RESPONSE, {
      ok: false,
      code: 'internal-error',
      error: 'request timed out',
    })
  })

  it('echoes only string and finite-number ids', () => {
    assert.equal(requestIdOf({ id: 'abc' }), 'abc')
    assert.equal(requestIdOf({ id: 0 }), 0)
    assert.equal(requestIdOf({ id: -7 }), -7)
    assert.equal(requestIdOf({ id: 1.5 }), 1.5)
    assert.equal(requestIdOf({ id: Number.NaN }), undefined)
    assert.equal(requestIdOf({ id: Number.POSITIVE_INFINITY }), undefined)
    assert.equal(requestIdOf({ id: true }), undefined)
    assert.equal(requestIdOf({ id: null }), undefined)
    assert.equal(requestIdOf({ id: {} }), undefined)
    assert.equal(requestIdOf([]), undefined)
    assert.equal(requestIdOf(null), undefined)

    const base = { ok: true, version: 1 }
    assert.deepEqual(withRequestId(base, 'x'), { ok: true, version: 1, id: 'x' })
    assert.deepEqual(withRequestId(base, undefined), base)
  })
})

describe('insert validation', () => {
  it('normalizes CRLF/CR and preserves valid modes and flags', () => {
    const result = validateInsertRequest({
      op: 'insert',
      text: 'one\r\ntwo\rthree\tfour',
      mode: 'append',
      submit: true,
      queue: false,
      force: true,
    })
    assert.deepEqual(result, {
      ok: true,
      request: {
        text: 'one\ntwo\nthree\tfour',
        mode: 'append',
        submit: true,
        queue: false,
        force: true,
      },
    })
    for (const mode of ['insert', 'append', 'replace']) {
      assert.equal(validateInsertRequest({ text: 'x', mode }).ok, true)
    }
    assert.deepEqual(validateInsertRequest({ text: 'x' }), { ok: true, request: { text: 'x' } })
  })

  it('rejects malformed shapes, modes, flags and control characters', () => {
    const invalid = [
      null,
      [],
      { text: 1 },
      { text: 'x', mode: 'sideways' },
      { text: 'x', submit: 'yes' },
      { text: 'x', queue: 1 },
      { text: 'x', force: 0 },
      { text: 'a\u0000b' },
      { text: 'a\u001b[31mb' },
      { text: 'a\u009bb' },
      { text: 'a\r\u0007b' },
      { text: '   ', submit: true },
      { text: '\n\t', submit: true },
    ]
    for (const input of invalid) {
      const result = validateInsertRequest(input)
      assert.equal(result.ok, false)
      assert.equal(result.code, 'invalid-request', JSON.stringify(input))
    }
  })

  it('allows whitespace-only edits but enforces the 256 KiB UTF-8 cap', () => {
    assert.equal(validateInsertRequest({ text: '  \n' }).ok, true)
    const exact = 'a'.repeat(MAX_TEXT_BYTES)
    assert.equal(validateInsertRequest({ text: exact }).ok, true)
    const oneTooMany = validateInsertRequest({ text: `${exact}b` })
    assert.equal(oneTooMany.ok, false)
    assert.equal(oneTooMany.code, 'text-too-large')
    assert.equal(oneTooMany.error, `text exceeds ${MAX_TEXT_BYTES} UTF-8 bytes`)

    // Multi-byte characters count by UTF-8 bytes, not code units.
    const multiByte = validateInsertRequest({ text: 'é'.repeat(MAX_TEXT_BYTES / 2 + 1) })
    assert.equal(multiByte.ok, false)
    assert.equal(multiByte.code, 'text-too-large')
  })
})

describe('tuiControl error mapping', () => {
  it('maps every refusal to its stable Emacs code', () => {
    assert.deepEqual(
      mapTuiError({ ok: false, reason: 'ui-blocked', modalKind: 'approval' }),
      { ok: false, code: 'ui-blocked', blocker: 'approval', error: 'TUI input is blocked by approval' },
    )
    assert.deepEqual(
      mapTuiError({ ok: false, reason: 'ui-blocked', modalKind: 'overlay' }),
      { ok: false, code: 'ui-blocked', blocker: 'overlay', error: 'TUI input is blocked by overlay' },
    )
    assert.deepEqual(
      mapTuiError({ ok: false, reason: 'ui-not-ready', detail: 'no app' }),
      { ok: false, code: 'not-ready', error: 'no app' },
    )
    assert.equal(mapTuiError({ ok: false, reason: 'switching' }).code, 'switching')
    assert.equal(mapTuiError({ ok: false, reason: 'connecting' }).code, 'connecting')
    assert.deepEqual(
      mapTuiError({ ok: false, reason: 'draft-non-empty', detail: 'draft exists' }),
      { ok: false, code: 'draft-non-empty', error: 'draft exists' },
    )
    assert.deepEqual(
      mapTuiError({ ok: false, reason: 'invalid-input', detail: 'text exceeds 262144 UTF-8 bytes' }),
      { ok: false, code: 'text-too-large', error: 'text exceeds 262144 UTF-8 bytes' },
    )
    assert.deepEqual(
      mapTuiError({ ok: false, reason: 'invalid-input', detail: 'bad input' }),
      { ok: false, code: 'invalid-request', error: 'bad input' },
    )
    assert.equal(mapTuiError({ ok: false, reason: 'weird' }).code, 'internal-error')
  })
})

describe('pure request dispatch', () => {
  it('handles ping without tuiControl and reports not-ready for status/insert', async () => {
    assert.deepEqual(
      await dispatchRequest({ id: 'p', op: 'ping' }, { instance: { pid: 11, dshPid: 22 } }),
      { ok: true, version: 1, pid: 11, dshPid: 22, id: 'p' },
    )
    assert.deepEqual(
      await dispatchRequest({ op: 'status' }, { instance: {} }),
      { ok: false, code: 'not-ready', error: 'tuiControl service is not available' },
    )
    assert.deepEqual(
      await dispatchRequest({ op: 'insert', text: 'x' }, { instance: {} }),
      { ok: false, code: 'not-ready', error: 'tuiControl service is not available' },
    )
  })

  it('rejects unknown or malformed requests and echoes valid ids on errors', async () => {
    const { control } = fakeTuiControl()
    const context = { tuiControl: control, instance: { pid: 1, dshPid: 2 } }
    assert.deepEqual(
      await dispatchRequest({ id: 'bad', op: 'nope' }, context),
      { ok: false, code: 'invalid-request', error: 'unknown op: nope', id: 'bad' },
    )
    assert.equal((await dispatchRequest([], context)).code, 'invalid-request')
    assert.equal((await dispatchRequest({ op: 5 }, context)).code, 'invalid-request')
    assert.equal((await dispatchRequest({ op: 'insert', text: 5 }, context)).code, 'invalid-request')
    assert.equal((await dispatchRequest({ id: true, op: 'ping' }, context)).id, undefined)
  })

  it('maps thrown tuiControl failures to internal-error', async () => {
    const { control } = fakeTuiControl({
      async status() {
        throw new Error('boom')
      },
    })
    assert.deepEqual(
      await dispatchRequest(
        { id: 9, op: 'status' },
        { tuiControl: control, instance: { pid: 1, dshPid: 2, cwd: '/work' } },
      ),
      { ok: false, code: 'internal-error', error: 'boom', id: 9 },
    )
  })

  it('forwards the optional folded flag from tuiControl insert responses', async () => {
    for (const folded of [true, false]) {
      const { control } = fakeTuiControl({
        async insert(request) {
          return {
            ok: true,
            applied: 'inserted',
            submitted: false,
            queued: false,
            draftLength: request.text.length,
            folded,
          }
        },
      })
      assert.deepEqual(
        await dispatchRequest(
          { id: `fold-${folded}`, op: 'insert', text: 'x' },
          { tuiControl: control, instance: {} },
        ),
        {
          ok: true,
          applied: 'inserted',
          submitted: false,
          queued: false,
          draftLength: 1,
          folded,
          id: `fold-${folded}`,
        },
      )
    }
    const { control } = fakeTuiControl({
      async insert() {
        return { ok: true, applied: 'inserted', submitted: false, queued: false, draftLength: 1 }
      },
    })
    const reply = await dispatchRequest({ op: 'insert', text: 'x' }, { tuiControl: control, instance: {} })
    assert.equal('folded' in reply, false)
  })
})
