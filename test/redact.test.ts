import { describe, expect, it } from 'vitest'
import { effectiveSecretValues, environmentSecretValues, redactSecrets, redactUrlCredentials, secretValues, urlHasCredentials } from '../src/core/redact.js'
import { dshProcessEnv } from '../src/dsh/spawn.js'
import type { ResolvedTarget } from '../src/types.js'

describe('diagnostic redaction', () => {
  it('collects credential-shaped env values longest-first', () => {
    const secrets = secretValues({
      API_KEY: 'abcd1234',
      DEEPSEEK_API_KEY: 'sk-very-long-secret',
      TOKEN: 'abc',
      HOME: '/home/someone',
    })
    expect(secrets).toEqual(['sk-very-long-secret', 'abcd1234'])
  })
  it('redacts configured values and common token shapes', () => {
    expect(redactSecrets('failed with abc123 at /x', ['abc123', 'longer-secret'])).toBe('failed with [redacted] at /x')
    expect(redactSecrets('key sk-1234567890abcdef leaked', [])).toBe('key [redacted] leaked')
    expect(redactSecrets('Authorization: Bearer tok123', [])).toBe('Authorization: Bearer [redacted]')
  })
  it('redacts underscore-prefixed GitHub tokens and hyphenated shapes alike (Wave B2)', () => {
    // Classic GitHub tokens use an underscore: the hyphen-only pattern missed them entirely.
    expect(redactSecrets('auth ghp_abcdefghijklmnopqrstuvwxyz0123 leaked', [])).toBe('auth [redacted] leaked')
    expect(redactSecrets('gho_abcdefghijklmnopqrstuvwxyz0123', [])).toBe('[redacted]')
    expect(redactSecrets('ghu_abcdefghijklmnopqrstuvwxyz0123', [])).toBe('[redacted]')
    expect(redactSecrets('ghs_abcdefghijklmnopqrstuvwxyz0123', [])).toBe('[redacted]')
    expect(redactSecrets('ghr_abcdefghijklmnopqrstuvwxyz0123', [])).toBe('[redacted]')
    expect(redactSecrets('fine-grained github_pat_11ABCDEFG0123456789abcdef done', [])).toBe('fine-grained [redacted] done')
    // The hyphenated families still match.
    expect(redactSecrets('pk-1234567890abcdef', [])).toBe('[redacted]')
    expect(redactSecrets('xoxb-1234567890-abcdefghij', [])).toBe('[redacted]')
    expect(redactSecrets('sk-1234567890abcdef', [])).toBe('[redacted]')
  })
  it('redacts Bearer tokens inside quoted JSON headers without eating the closing quote (Wave B2)', () => {
    expect(redactSecrets('{"Authorization": "Bearer tok123"}', [])).toBe('{"Authorization": "Bearer [redacted]"}')
    expect(redactSecrets("headers: 'authorization': 'Bearer s3cr3t'", [])).toBe("headers: 'authorization': 'Bearer [redacted]'")
    expect(redactSecrets('Authorization: Bearer tok123', [])).toBe('Authorization: Bearer [redacted]')
    expect(redactSecrets('Authorization="Bearer tok123"', [])).toBe('Authorization="Bearer [redacted]"')
  })
  it('redacts URL credentials in the text itself', () => {
    expect(redactSecrets('endpoint http://operator:pw123@host:8001/v1', [])).toBe('endpoint http://[redacted]@host:8001/v1')
    expect(redactUrlCredentials('https://token@example.test')).toBe('https://[redacted]@example.test')
    expect(urlHasCredentials('http://host:8001')).toBe(false)
    expect(urlHasCredentials('http://user:pass@host:8001')).toBe(true)
  })
  it('redacts a userinfo that itself contains an @ (multi-@ authority)', () => {
    // `user@foo:SECRET_PASS@evil.com` is one userinfo ending at the LAST `@` of the authority:
    // stopping at the first `@` left `SECRET_PASS@evil.com` sitting in the output.
    const leaked = 'ssh://user@foo:SECRET_PASS@evil.com/r.git'
    expect(urlHasCredentials(leaked)).toBe(true)
    expect(redactUrlCredentials(leaked)).toBe('ssh://[redacted]@evil.com/r.git')
    expect(redactSecrets(`clone ${leaked} now`, [])).toBe('clone ssh://[redacted]@evil.com/r.git now')
    expect(redactSecrets(`clone ${leaked} now`, [])).not.toContain('SECRET_PASS')
    // The git+ shorthand carries the same userinfo.
    expect(redactUrlCredentials('git+ssh://user@foo:SECRET_PASS@evil.com/r.git'))
      .toBe('git+ssh://[redacted]@evil.com/r.git')
    // An `@` inside the path/query is not userinfo and is left alone.
    expect(urlHasCredentials('https://host/a@b')).toBe(false)
    expect(redactUrlCredentials('https://host/a@b?x=c@d')).toBe('https://host/a@b?x=c@d')
  })

  it('redacts URL userinfo behind a word prefix and multiple git+ shorthands', () => {
    // `see:https://…` (a URL inside prose) and repeated `git+` prefixes still carry userinfo.
    expect(redactUrlCredentials('see:https://user:pw@host/r.git')).toBe('see:https://[redacted]@host/r.git')
    expect(redactUrlCredentials('git+git+https://user:pw@host/r.git')).toBe('git+git+https://[redacted]@host/r.git')
    expect(urlHasCredentials('see:https://user:pw@host')).toBe(true)
    expect(urlHasCredentials('git+git+https://token@host/r.git')).toBe(true)
    // A scheme must start a word: `1https://…` is not a URL (it does not even parse), so
    // the lookbehind keeps it untouched while `https://…` after a bare `:` still matches.
    expect(redactUrlCredentials('1https://user:pw@host')).toBe('1https://user:pw@host')
    expect(urlHasCredentials('1https://user:pw@host')).toBe(false)
  })

  it('catches the credential spellings new URL parses without a literal //', () => {
    // WHATWG `new URL` treats `\` as `/` for special schemes and accepts `https:user@host`:
    // each of these carries a username/password even though the string has no `scheme://`.
    const forms = [
      'https:user:SECRET@host',
      'https:/\\user:SECRET@host',
      'https:\\\\user:SECRET@host',
      'git+https:/\\user:SECRET@host',
      'git+git+https:user:SECRET@host',
      'https:token@host',
    ]
    for (const form of forms) {
      expect(urlHasCredentials(form), form).toBe(true)
      const redacted = redactUrlCredentials(form)
      expect(redacted, form).not.toContain('SECRET')
      expect(redacted, form).not.toContain('token')
      expect(redacted, form).toContain('[redacted]@')
      expect(redactSecrets(`clone ${form} now`, [])).not.toContain('SECRET')
    }
    // Plain URLs without userinfo and ordinary prose stay unredacted.
    expect(urlHasCredentials('https://host:8001/v1')).toBe(false)
    expect(urlHasCredentials('not a url at all')).toBe(false)
    expect(redactUrlCredentials('https://host:8001/v1')).toBe('https://host:8001/v1')
  })

  it('redacts sensitive query parameters (tokens in ?access_token=… and friends)', () => {
    expect(redactUrlCredentials('https://host/r.git?access_token=tok123')).toBe('https://host/r.git?access_token=[redacted]')
    // Every sensitive name is covered, in any case, and the rest of the query survives.
    const many = 'https://host/r.git?token=a&x=1&api_key=b&apikey=c&private_token=d&secret=e&auth=f&password=g&key=h'
    expect(redactUrlCredentials(many)).toBe(
      'https://host/r.git?token=[redacted]&x=1&api_key=[redacted]&apikey=[redacted]&private_token=[redacted]'
      + '&secret=[redacted]&auth=[redacted]&password=[redacted]&key=[redacted]',
    )
    // Case-insensitive, stops at the fragment, keeps an inert parameter whose name merely
    // contains a sensitive one (`monkey` must not be redacted as `key`).
    expect(redactUrlCredentials('https://host/r.git?Token=abc#frag')).toBe('https://host/r.git?Token=[redacted]#frag')
    expect(redactUrlCredentials('https://host/r.git?monkey=1&ref=main')).toBe('https://host/r.git?monkey=1&ref=main')
    // `redactSecrets` (the pass used before printing) applies the same query redaction.
    expect(redactSecrets('clone https://host/r.git?access_token=tok123', [])).toBe('clone https://host/r.git?access_token=[redacted]')
    expect(redactUrlCredentials('https://host/r.git?a=1')).toBe('https://host/r.git?a=1')
  })

  it('redacts query tokens without swallowing punctuation around the URL (Round 3 M2)', () => {
    // The old value class was `[^&#\s"']+`, i.e. "everything up to `&` or whitespace", so a
    // redacted URL ate the closing `)` of a Markdown link, the closing backtick of inline
    // code, a trailing `>`, `,` or a `;`-separated tail. The value is now limited to URL
    // parameter characters, so the surrounding punctuation survives untouched.
    expect(redactUrlCredentials('See [docs](https://h/x?token=abc) for more.'))
      .toBe('See [docs](https://h/x?token=[redacted]) for more.')
    expect(redactUrlCredentials('`curl https://h/x?key=abc`')).toBe('`curl https://h/x?key=[redacted]`')
    expect(redactUrlCredentials('https://h/x?token=abc>')).toBe('https://h/x?token=[redacted]>')
    expect(redactUrlCredentials('https://h/x?token=abc,')).toBe('https://h/x?token=[redacted],')
    expect(redactUrlCredentials('https://h/x?token=abc;other=1')).toBe('https://h/x?token=[redacted];other=1')
    expect(redactUrlCredentials('https://h/x?token=abc"quoted"')).toBe('https://h/x?token=[redacted]"quoted"')
    // A value made of the allowed URL characters is still redacted whole.
    expect(redactUrlCredentials('https://h/x?token=abc-_.~%2F%2B%3D')).toBe('https://h/x?token=[redacted]')
    // Plain prose that happens to contain `?key=value` is not a URL query: the lookbehind
    // needs a URL/path character before the `?`/`&`.
    expect(redactUrlCredentials('what ?key=value and ?token=abc')).toBe('what ?key=value and ?token=abc')
    expect(redactUrlCredentials('?token=abc')).toBe('?token=abc')
  })

  it('covers the additional sensitive query keys (Round 3 M2)', () => {
    expect(redactUrlCredentials('https://h/x?client_secret=s1&refresh_token=s2&sig=s3&x-amz-security-token=s4&api-key=s5'))
      .toBe('https://h/x?client_secret=[redacted]&refresh_token=[redacted]&sig=[redacted]&x-amz-security-token=[redacted]&api-key=[redacted]')
    // Case-insensitive, and still only anchored on `?`/`&` so `?signal=1` stays readable.
    expect(redactUrlCredentials('https://h/x?SIG=abc&api-key=def')).toBe('https://h/x?SIG=[redacted]&api-key=[redacted]')
    expect(redactUrlCredentials('https://h/x?signal=1&ref=main')).toBe('https://h/x?signal=1&ref=main')
  })

  it('redacts queries anchored on =, & or an IPv6 bracket (Round 3 M1)', () => {
    // The lookbehind must accept every character that can legally sit right before a `?`/`&`
    // in a real URL, not just an alphanumeric path character: an empty preceding parameter
    // leaves `=`, a doubled separator leaves `&`, and a bracketed IPv6 authority ends in `]`.
    expect(redactUrlCredentials('https://h/x?a=&access_token=SECRET')).toBe('https://h/x?a=&access_token=[redacted]')
    expect(redactUrlCredentials('https://[::1]?token=SECRET')).toBe('https://[::1]?token=[redacted]')
    expect(redactUrlCredentials('https://h/x&&token=SECRET')).toBe('https://h/x&&token=[redacted]')
    expect(redactUrlCredentials('http://[2001:db8::1]:8001/r?a=1&sig=SECRET')).toBe('http://[2001:db8::1]:8001/r?a=1&sig=[redacted]')
    // Plain prose is still not a URL query: a space (or any non-URL character) before the
    // `?`/`&` keeps it untouched.
    expect(redactUrlCredentials('what ?key=value and ?token=abc')).toBe('what ?key=value and ?token=abc')
    expect(redactUrlCredentials('is &token=abc preceded by prose?')).toBe('is &token=abc preceded by prose?')
    // Non-sensitive parameters after `=`/`&`/`]` stay readable.
    expect(redactUrlCredentials('https://[::1]?signal=1&a=&ref=main')).toBe('https://[::1]?signal=1&a=&ref=main')
    // Linear-time still holds with the wider lookbehind class.
    const misses = 'a=&'.repeat(50_000)
    const started = performance.now()
    expect(redactUrlCredentials(misses)).toBe(misses)
    expect(performance.now() - started).toBeLessThan(50)
  })

  it('keeps the query redaction linear on 200k characters (Round 3 M2)', () => {
    // Near-misses (`?token=` with no value character) are the worst case for the anchored
    // alternation: every `?` must fail fast, never rescan the tail.
    const misses = '?token='.repeat(29_000)
    const matched = 'https://host/r.git?access_token=tok&'.repeat(6_000)
    expect(misses.length).toBeGreaterThanOrEqual(200_000)
    expect(matched.length).toBeGreaterThanOrEqual(200_000)
    const started = performance.now()
    expect(redactUrlCredentials(misses)).toBe(misses)
    expect(redactUrlCredentials(matched)).toBe(matched.replaceAll('access_token=tok', 'access_token=[redacted]'))
    expect(performance.now() - started).toBeLessThan(50)
  })

  it('redacts a 100k-character non-URL blob in linear time (no catastrophic backtracking)', () => {
    const blob = 'a'.repeat(100_000)
    const started = performance.now()
    expect(redactSecrets(blob, [])).toBe(blob)
    expect(redactUrlCredentials(blob)).toBe(blob)
    expect(urlHasCredentials(blob)).toBe(false)
    expect(performance.now() - started).toBeLessThan(100)
  })

  it('keeps repeated "+" runs in one token linear (no backtracking over the git+ prefix group)', () => {
    // The loose-scheme pattern has a `(?:[a-z][...]*\+)*` prefix group. With `+` inside the
    // inner class every `+` in `a+a+a+…@` could be read either as part of the scheme run or
    // as the prefix separator, so a non-matching token backtracked exponentially (seconds for
    // 30 repetitions). `+` is excluded from the inner run now: one way to split each prefix.
    const tricky = `${'a+'.repeat(30)}@`
    const started = performance.now()
    expect(urlHasCredentials(tricky)).toBe(false)
    expect(redactUrlCredentials(tricky)).toBe(tricky)
    expect(redactSecrets(tricky, [])).toBe(tricky)
    expect(performance.now() - started).toBeLessThan(50)
    // Repeated `git+` prefixes still parse and still carry their userinfo.
    expect(urlHasCredentials('git+git+https://token@host/r.git')).toBe(true)
    expect(redactUrlCredentials('git+git+https://token@host/r.git')).toBe('git+git+https://[redacted]@host/r.git')
  })
})

describe('effective secret values', () => {
  it('covers the inherited environment, not just the target env', () => {
    const secrets = effectiveSecretValues({ API_KEY: 'target-marker-1111' }, {
      GITHUB_TOKEN: 'inherited-marker-2222',
      HOME: '/home/someone',
      PATH: '/usr/bin',
    })
    expect(secrets).toEqual(['inherited-marker-2222', 'target-marker-1111'])
  })
  it('skips inherited values that are just paths, and target env wins for a shared key', () => {
    const secrets = effectiveSecretValues({ API_KEY: 'target-marker-1111' }, {
      SSH_AUTH_SOCK: '/tmp/ssh-agent.sock',
      API_KEY: 'inherited-shadowed-marker',
      MY_SECRET: './relative/path',
    })
    expect(secrets).toEqual(['target-marker-1111'])
  })
  it('honours skipPaths for an explicit scan', () => {
    expect(secretValues({ SSH_AUTH_SOCK: '/tmp/ssh-agent.sock', API_KEY: 'abcd1234' }, { skipPaths: true }))
      .toEqual(['abcd1234'])
    expect(secretValues({ SSH_AUTH_SOCK: '/tmp/ssh-agent.sock' })).toEqual(['/tmp/ssh-agent.sock'])
  })
})

describe('the environment the child is spawned with', () => {
  const spawnTarget = (env: Record<string, string> = {}): ResolvedTarget => ({
    name: 'stub', profile: 'stub', dshHome: '/home/someone/.dsh', cwd: '/repo', patches: [], env,
  })

  it('scans the child env object as-is, launcher-added keys included', () => {
    // `dshProcessEnv` is the object handed to `spawn`, so anything the launcher puts
    // in it (here a credential-shaped key of its own) is scanned — the old
    // `process.env` + `target.env` merge never saw such a key.
    const childEnv = {
      ...dshProcessEnv(spawnTarget({ API_KEY: 'target-marker-1111' }), {
        GITHUB_TOKEN: 'inherited-marker-2222',
        SSH_AUTH_SOCK: '/tmp/ssh-agent.sock',
      }),
      SPAWN_TOKEN: 'launcher-marker-3333',
    }
    expect(environmentSecretValues(childEnv)).toEqual([
      'inherited-marker-2222',
      'launcher-marker-3333',
      'target-marker-1111',
    ])
  })

  it('does not re-merge process.env into an explicit child env', () => {
    expect(environmentSecretValues({ API_KEY: 'only-marker-4444' })).toEqual(['only-marker-4444'])
  })
})
