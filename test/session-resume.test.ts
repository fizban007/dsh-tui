import { describe, expect, it } from 'vitest'
import {
  lookupResumeSessionId,
  MIN_RESUME_ID_PREFIX,
  normalizeResumeTitle,
  ResumeSessionMatchError,
  resolveResumeSession,
  resumeCandidateLabel,
} from '../src/core/sessions.js'
import { SessionController } from '../src/ui/controller.js'
import { FLARE_BRIDGE_METHODS, makeFakeConnection } from './support/fixtures.js'

const SESSIONS = [
  { sessionId: 'a1b2c3d4-1111-2222-3333-444455556666', title: 'Fix login bug' },
  { sessionId: 'a1b2c3d4-9999-8888-7777-666655554444', title: 'Fix login tests' },
  { sessionId: 'deadbeef-0000-1111-2222-333344445555', title: 'Polish parser_notes' },
  { sessionId: 'f00dfeed-aaaa-bbbb-cccc-dddddddddddd', title: 'Untitled-ish work' },
]

describe('resume target resolver', () => {
  it('matches an exact session id before any title or prefix tier', () => {
    const match = resolveResumeSession('deadbeef-0000-1111-2222-333344445555', SESSIONS)
    expect(match.sessionId).toBe('deadbeef-0000-1111-2222-333344445555')
    // A title equal to an id resolves as the id when both exist.
    const collision = [
      { sessionId: 'abcdef12-0000-0000-0000-000000000000', title: 'Other' },
      { sessionId: '99999999-0000-0000-0000-000000000000', title: 'abcdef12-0000-0000-0000-000000000000' },
    ]
    expect(resolveResumeSession('abcdef12-0000-0000-0000-000000000000', collision).sessionId)
      .toBe('abcdef12-0000-0000-0000-000000000000')
  })

  it('matches a unique id prefix of at least six characters and fails ambiguous prefixes', () => {
    expect(MIN_RESUME_ID_PREFIX).toBe(6)
    expect(resolveResumeSession('deadbe', SESSIONS).sessionId)
      .toBe('deadbeef-0000-1111-2222-333344445555')
    // Shorter than six characters never matches by prefix.
    expect(() => resolveResumeSession('deadb', SESSIONS)).toThrow('No session matching "deadb"')
    // Two ids share the eight-character prefix a1b2c3d4: ambiguous, never guessed.
    expect(() => resolveResumeSession('a1b2c3d4', SESSIONS)).toThrow(ResumeSessionMatchError)
    try {
      resolveResumeSession('a1b2c3d4', SESSIONS)
    } catch (error) {
      expect(error).toBeInstanceOf(ResumeSessionMatchError)
      const failure = error as ResumeSessionMatchError
      expect(failure.code).toBe('ambiguous')
      expect(failure.candidates).toHaveLength(2)
      expect(failure.message).toContain('a1b2c3d4  Fix login bug')
      expect(failure.message).toContain('a1b2c3d4  Fix login tests')
    }
  })

  it('matches normalized exact titles (case, hyphen, underscore and whitespace insensitive)', () => {
    expect(normalizeResumeTitle('  Fix_LOGIN---Bug ')).toBe('fix login bug')
    expect(resolveResumeSession('fix-login-bug', SESSIONS).sessionId)
      .toBe('a1b2c3d4-1111-2222-3333-444455556666')
    expect(resolveResumeSession('FIX_LOGIN_BUG', SESSIONS).sessionId)
      .toBe('a1b2c3d4-1111-2222-3333-444455556666')
    expect(resolveResumeSession('Polish parser notes', SESSIONS).sessionId)
      .toBe('deadbeef-0000-1111-2222-333344445555')
    expect(resolveResumeSession('polish-parser-notes', SESSIONS).sessionId)
      .toBe('deadbeef-0000-1111-2222-333344445555')
  })

  it('matches a unique normalized title substring and lists ambiguity at that tier', () => {
    expect(resolveResumeSession('parser', SESSIONS).sessionId)
      .toBe('deadbeef-0000-1111-2222-333344445555')
    // "login" is a substring of two titles: ambiguous, listing both candidates.
    expect(() => resolveResumeSession('login', SESSIONS)).toThrow(ResumeSessionMatchError)
    try {
      resolveResumeSession('login', SESSIONS)
    } catch (error) {
      const failure = error as ResumeSessionMatchError
      expect(failure.code).toBe('ambiguous')
      expect(failure.message).toContain('a1b2c3d4  Fix login bug')
      expect(failure.message).toContain('a1b2c3d4  Fix login tests')
    }
    // Exact normalized title wins over a substring match even when a shorter title also
    // contains the exact title.
    const nested = [
      { sessionId: '11111111-0000-0000-0000-000000000000', title: 'Fix login bug' },
      { sessionId: '22222222-0000-0000-0000-000000000000', title: 'Fix login bug in tests' },
    ]
    expect(resolveResumeSession('fix-login-bug', nested).sessionId)
      .toBe('11111111-0000-0000-0000-000000000000')
  })

  it('fails cleanly when nothing matches, with a readable candidate label format', () => {
    try {
      resolveResumeSession('nonexistent', SESSIONS)
    } catch (error) {
      expect(error).toBeInstanceOf(ResumeSessionMatchError)
      const failure = error as ResumeSessionMatchError
      expect(failure.code).toBe('not-found')
      expect(failure.message).toBe('No session matching "nonexistent"')
      expect(failure.candidates).toEqual([])
    }
    expect(resumeCandidateLabel({
      sessionId: '1234567890abcdef',
      title: 'A\n  title',
    })).toBe('12345678  A title')
    expect(resumeCandidateLabel({ sessionId: '1234567890abcdef' })).toBe('12345678  (untitled)')
  })
})

describe('lookupResumeSessionId and controller integration', () => {
  it('resolves through a session listing and preserves exact-id fallback when listing is unavailable', async () => {
    await expect(lookupResumeSessionId('fix-login-bug', async () => ({ sessions: SESSIONS })))
      .resolves.toBe('a1b2c3d4-1111-2222-3333-444455556666')
    await expect(lookupResumeSessionId('deadbe', async () => ({ sessions: SESSIONS })))
      .resolves.toBe('deadbeef-0000-1111-2222-333344445555')
    await expect(lookupResumeSessionId('missing-title', async () => ({ sessions: SESSIONS })))
      .rejects.toThrow('No session matching "missing-title"')
    await expect(lookupResumeSessionId('login', async () => ({ sessions: SESSIONS })))
      .rejects.toThrow(/Ambiguous session "login"/)
    // A server without session/list keeps legacy direct-id behavior.
    await expect(lookupResumeSessionId('legacy-id', async () => { throw new Error('unknown method') }))
      .resolves.toBe('legacy-id')
    await expect(lookupResumeSessionId('legacy-id', async () => ({}))).resolves.toBe('legacy-id')
  })

  it('controller.resolveResumeId asks session/list with the scan limit', async () => {
    const fake = makeFakeConnection({
      'session/list': () => ({ sessions: SESSIONS }),
    }, { methods: [...FLARE_BRIDGE_METHODS] })
    const controller = new SessionController(fake.connection)
    await expect(controller.resolveResumeId('fix-login-bug'))
      .resolves.toBe('a1b2c3d4-1111-2222-3333-444455556666')
    expect(fake.calls.find(([method]) => method === 'session/list')).toEqual([
      'session/list', { limit: 1000 },
    ])
    await expect(controller.resolveResumeId('missing')).rejects.toThrow(
      'No session matching "missing"',
    )
  })
})
