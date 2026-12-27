import { describe, expect, it } from 'vitest'
import {
  createStreamingSecretRedactor, effectiveSecretValues, environmentSecretValues, redactSecrets,
  redactUrlCredentials, secretValues, urlHasCredentials,
} from '../src/core/redact.js'
import { dshProcessEnv } from '../src/dsh/spawn.js'
import type { ResolvedProfile } from '../src/types.js'
import { ciBudget } from './support/timing.js'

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
    expect(performance.now() - started).toBeLessThan(ciBudget(50, 250))
  })

  it('redacts query values carrying internal punctuation and keeps trailing prose punctuation (Round 3 follow-up)', () => {
    // A token value may contain `@`, `:`, `!`, `$`, `*`, `,` or `|` — the old URL-character
    // class stopped at the first one, which leaked `@ssw0rd` after redacting only `p`.
    expect(redactUrlCredentials('https://h/x?password=p@ssw0rd')).toBe('https://h/x?password=[redacted]')
    expect(redactUrlCredentials('https://h/x?token=tok:abcSECRET')).toBe('https://h/x?token=[redacted]')
    expect(redactUrlCredentials('https://h/x?token=a!b$c*d,e|f')).toBe('https://h/x?token=[redacted]')
    // Closing punctuation that belongs to the surrounding prose is trimmed back out.
    expect(redactUrlCredentials('See [docs](https://h/x?token=abc) for more.'))
      .toBe('See [docs](https://h/x?token=[redacted]) for more.')
    expect(redactUrlCredentials('`curl https://h/x?key=abc`')).toBe('`curl https://h/x?key=[redacted]`')
    expect(redactUrlCredentials('(https://h/x?token=abc).')).toBe('(https://h/x?token=[redacted]).')
    expect(redactUrlCredentials('https://h/x?token=abc,')).toBe('https://h/x?token=[redacted],')
    expect(redactUrlCredentials('https://h/x?token=abc!')).toBe('https://h/x?token=[redacted]!')
    expect(redactUrlCredentials('https://h/x?token=abc>')).toBe('https://h/x?token=[redacted]>')
    expect(redactUrlCredentials('https://h/x?token=abc"quoted"')).toBe('https://h/x?token=[redacted]"quoted"')
    expect(redactUrlCredentials('https://h/x?token=abc;other=1')).toBe('https://h/x?token=[redacted];other=1')
    // A value made only of closing punctuation names no secret.
    expect(redactUrlCredentials('https://h/x?token=)')).toBe('https://h/x?token=)')
    // Redaction is idempotent: an already-redacted value (`[redacted]`) must not match again —
    // running it twice must not produce `[redacted]]` (update.ts redacts at two layers).
    for (const once of [
      'https://h/x?access_token=[redacted]&x=1/',
      redactUrlCredentials('https://h/x?password=p@ssw0rd'),
      redactUrlCredentials('https://u:SE\tCRET@host'),
    ]) {
      expect(redactUrlCredentials(once), once).toBe(once)
    }
  })

  it('redacts OAuth fragments, ;-separated params and percent-encoded names (Round 3 follow-up)', () => {
    expect(redactUrlCredentials('https://h/cb#access_token=SECRET&token_type=bearer'))
      .toBe('https://h/cb#access_token=[redacted]&token_type=bearer')
    expect(redactUrlCredentials('https://h/cb#id_token=SECRET')).toBe('https://h/cb#id_token=[redacted]')
    expect(redactUrlCredentials('https://h/x?code=abc123&state=xyz')).toBe('https://h/x?code=[redacted]&state=xyz')
    expect(redactUrlCredentials('https://h/x?&token=SECRET')).toBe('https://h/x?&token=[redacted]')
    expect(redactUrlCredentials('https://h/x?a=1;token=SECRET')).toBe('https://h/x?a=1;token=[redacted]')
    expect(redactUrlCredentials('https://h/x;token=SECRET')).toBe('https://h/x;token=[redacted]')
    expect(redactUrlCredentials('https://h/x?x-amz-signature=s1&x-amz-credential=s2&access_key=s3'))
      .toBe('https://h/x?x-amz-signature=[redacted]&x-amz-credential=[redacted]&access_key=[redacted]')
    // A percent-encoded name is decoded before the lookup, and the original spelling is kept.
    expect(redactUrlCredentials('https://h/x?%61ccess_token=SECRET')).toBe('https://h/x?%61ccess_token=[redacted]')
    // Prose and non-sensitive parameters stay readable.
    expect(redactUrlCredentials('what ?key=value and ?token=abc')).toBe('what ?key=value and ?token=abc')
    expect(redactUrlCredentials('https://h/x?monkey=1&state=1')).toBe('https://h/x?monkey=1&state=1')
  })

  it('keeps non-URL code and log text out of query redaction (v0.4.3 M4)', () => {
    // The query scan used to run over the whole text, so a generic parameter name behind a
    // `?`, `;`, `&` or `#` rewrote ordinary code and log lines inside `/export` transcripts
    // (`return a?code=1:2}` became `return a?code=[redacted]:2}`). Query/fragment redaction is
    // scoped to URL tokens now: only a `scheme://…` token is a URL query.
    for (const code of [
      'return a?code=1:2}',
      'x=1;code=5;y=2',
      'status?code=404',
      'foo.c;sig=SIGSEGV',
      'ts=4;key=val',
      'a&key=b',
      'cfg?auth=none',
    ]) {
      expect(redactUrlCredentials(code), code).toBe(code)
      expect(redactSecrets(code, []), code).toBe(code)
    }
    // A URL on the same line is still redacted — only the non-URL token is left alone.
    expect(redactUrlCredentials('const u = "https://h/x?token=abc"; return a?code=1:2}'))
      .toBe('const u = "https://h/x?token=[redacted]"; return a?code=1:2}')
    expect(redactSecrets('curl https://h/x?code=abc\nstatus?code=404', []))
      .toBe('curl https://h/x?code=[redacted]\nstatus?code=404')
    expect(redactSecrets('ts=4;key=val https://h/x?password=p@ssw0rd', []))
      .toBe('ts=4;key=val https://h/x?password=[redacted]')
  })

  it('stops userinfo scans at tabs so a TSV column is never eaten (v0.4.3 M4)', () => {
    // A tab is the TSV column separator: `bob:pw@host` after one is a different cell, not a
    // userinfo spliced onto the URL in front of it. The username run stops at the tab, so the
    // line keeps all three columns.
    const tsv = 'https://x.com\tbob:pw@host\tz'
    expect(redactUrlCredentials(tsv)).toBe(tsv)
    expect(redactSecrets(tsv, [])).toBe(tsv)
    expect(urlHasCredentials(tsv)).toBe(false)
    // A credentialed URL in a column still loses its userinfo, and the columns survive.
    expect(redactUrlCredentials('https://u:pw@host\tz')).toBe('https://[redacted]@host\tz')
    expect(redactUrlCredentials('a\thttps://u:pw@host\tz')).toBe('a\thttps://[redacted]@host\tz')
    // A tab inside the password of a `user:pass@` is still one credential (WHATWG strips it).
    expect(redactUrlCredentials('https://u:SE\tCRET@host')).toBe('https://[redacted]@host')
    expect(urlHasCredentials('https://u:SE\tCRET@host')).toBe(true)
  })

  it('redacts URL fragments, Google signatures and Markdown-wrapped values (v0.4.3 M4)', () => {
    expect(redactUrlCredentials('https://h/x#access_token=abc')).toBe('https://h/x#access_token=[redacted]')
    expect(redactUrlCredentials('https://h/x?code=abc')).toBe('https://h/x?code=[redacted]')
    expect(redactUrlCredentials('https://h/x?X-Goog-Signature=abc')).toBe('https://h/x?X-Goog-Signature=[redacted]')
    expect(redactUrlCredentials('https://h/x?X-Amz-Signature=abc')).toBe('https://h/x?X-Amz-Signature=[redacted]')
    expect(redactUrlCredentials('https://h/x?password=p@ssw0rd')).toBe('https://h/x?password=[redacted]')
    // Markdown `)` and a wrapping backtick survive while the value is redacted whole.
    expect(redactUrlCredentials('See [docs](https://h/x?password=p@ssw0rd) for more.'))
      .toBe('See [docs](https://h/x?password=[redacted]) for more.')
    expect(redactUrlCredentials('`curl https://h/x?password=p@ssw0rd`'))
      .toBe('`curl https://h/x?password=[redacted]`')
    expect(redactSecrets('See [docs](https://h/x?X-Goog-Signature=abc).', []))
      .toBe('See [docs](https://h/x?X-Goog-Signature=[redacted]).')
  })

  it('keeps the URL-token query scan linear on 200k characters of code (v0.4.3 M4)', () => {
    const code = 'status?code=404 foo.c;sig=SIGSEGV ts=4;key=val a&key=b '.repeat(4_000)
    const urls = 'https://h/x?token=abc&state=1 '.repeat(7_000)
    const mixed = `${code}https://h/x?token=abc`
    expect(code.length).toBeGreaterThanOrEqual(200_000)
    expect(urls.length).toBeGreaterThanOrEqual(200_000)
    // Code with no URL scheme at all takes the fast path (no token cut, no regex).
    const fastStarted = performance.now()
    expect(redactUrlCredentials(code)).toBe(code)
    expect(redactSecrets(code, [])).toBe(code)
    expect(performance.now() - fastStarted).toBeLessThan(ciBudget(10, 50))
    // One URL among 200k characters of code still costs one linear token pass.
    const started = performance.now()
    expect(redactUrlCredentials(mixed)).toBe(`${code}https://h/x?token=[redacted]`)
    expect(redactUrlCredentials(urls)).toBe(urls.replaceAll('token=abc', 'token=[redacted]'))
    expect(performance.now() - started).toBeLessThan(ciBudget(50, 250))
  })

  it('redacts relative-path and host:port URL queries without touching code (v0.4.5 L12)', () => {
    // The scheme-only rule (`scheme://…`) left every relative URL unredacted: an HTTP request
    // line, a `Location:` header, a redirect target and a Markdown link all carry a path in
    // front of the query without a scheme. Unambiguous names redact in any token; generic
    // names (`code`, `key`, `sig`, `auth`) need a path before the `?`/`#` to count.
    const forms: Array<[string, string]> = [
      ['GET /oauth/cb?code=SECRET HTTP/1.1', 'GET /oauth/cb?code=[redacted] HTTP/1.1'],
      ['redirect_uri=/cb?access_token=SECRET', 'redirect_uri=/cb?access_token=[redacted]'],
      ['Location: /login#access_token=SECRET', 'Location: /login#access_token=[redacted]'],
      ['www.h.com/cb?code=SECRET', 'www.h.com/cb?code=[redacted]'],
      ['host:8080/x?token=SECRET', 'host:8080/x?token=[redacted]'],
      // The Markdown link's closing `)` belongs to the prose and survives the redaction.
      ['[link](/cb?token=SECRET)', '[link](/cb?token=[redacted])'],
      ['./cb?key=SECRET', './cb?key=[redacted]'],
      ['/x?jwt=SECRET', '/x?jwt=[redacted]'],
      ['cfg?jwt=SECRET', 'cfg?jwt=[redacted]'],
      ['GET /cb?sig=SECRET&auth=OTHER HTTP/1.1', 'GET /cb?sig=[redacted]&auth=[redacted] HTTP/1.1'],
    ]
    for (const [form, expected] of forms) {
      expect(redactUrlCredentials(form), form).toBe(expected)
      expect(redactSecrets(form, []), form).toBe(expected)
      // Redacting twice is a no-op: `[redacted]` never matches again.
      expect(redactUrlCredentials(expected), form).toBe(expected)
    }

    // Ordinary code and log text stays byte-identical: no path before the `?`/`#`/`;`, so a
    // generic name there is a word rather than a query parameter.
    for (const code of [
      'return a?code=1:2}',
      'x=1;code=5;y=2',
      'status?code=404',
      'foo.c;sig=SIGSEGV',
      'ts=4;key=val',
      'a&key=b',
      'cfg?auth=none',
      // A bare parameter with no token character before its separator is still not a query.
      '?token=abc',
      'what ?key=value and ?token=abc',
      'is &token=abc preceded by prose?',
    ]) {
      expect(redactUrlCredentials(code), code).toBe(code)
      expect(redactSecrets(code, []), code).toBe(code)
    }

    // A relative URL and a code fragment on the same line are handled independently.
    expect(redactUrlCredentials('GET /oauth/cb?code=SECRET then return a?code=1:2}'))
      .toBe('GET /oauth/cb?code=[redacted] then return a?code=1:2}')
    expect(redactSecrets('status?code=404 and host:8080/x?token=SECRET', []))
      .toBe('status?code=404 and host:8080/x?token=[redacted]')
  })

  it('redacts bare apikey and percent-encoded parameter names on any token (v0.4.5 M1)', () => {
    // Two unambiguous spellings carried no literal the pre-scan could see: the undecorated
    // `apikey` (only `api_key`/`api-key` were listed) and a percent-encoded name (`%74oken`
    // is `token`). On a token with no `/` before its `?`/`#` both were skipped and leaked.
    const forms: Array<[string, string]> = [
      ['host:8080?apikey=XyZ987', 'host:8080?apikey=[redacted]'],
      ['cfg?apikey=XyZ987', 'cfg?apikey=[redacted]'],
      ['foo?%74oken=XyZ987', 'foo?%74oken=[redacted]'],
      ['foo?%70assword=XyZ987', 'foo?%70assword=[redacted]'],
      ['/cb?%61ccess_token=XyZ987', '/cb?%61ccess_token=[redacted]'],
      ['https://h/x?apikey=XyZ987', 'https://h/x?apikey=[redacted]'],
      // A percent escape in front of a generic name keeps its clear spelling's path rule.
      ['GET /cb?%63ode=XyZ987 HTTP/1.1', 'GET /cb?%63ode=[redacted] HTTP/1.1'],
    ]
    for (const [form, expected] of forms) {
      expect(redactUrlCredentials(form), form).toBe(expected)
      expect(redactSecrets(form, []), form).toBe(expected)
      // Redacting twice is a no-op: `[redacted]` never matches again.
      expect(redactUrlCredentials(expected), form).toBe(expected)
    }

    // The percent escape is a scan trigger, never a verdict: a generic name still needs a
    // path before its separator, and a stray escape redacts nothing on its own.
    for (const kept of [
      'status?%63ode=404',
      'foo?%61uth=none',
      'foo.c;%73ig=SIGSEGV',
      'ts=4;%6bey=val',
      'progress=50%&done=1',
      'decodeURIComponent("%74oken=abc")',
    ]) {
      expect(redactUrlCredentials(kept), kept).toBe(kept)
      expect(redactSecrets(kept, []), kept).toBe(kept)
    }

    // Ordinary code and log text is still byte-identical.
    for (const code of [
      'return a?code=1:2}',
      'x=1;code=5;y=2',
      'status?code=404',
      'foo.c;sig=SIGSEGV',
      'ts=4;key=val',
      'a&key=b',
      'cfg?auth=none',
    ]) {
      expect(redactUrlCredentials(code), code).toBe(code)
      expect(redactSecrets(code, []), code).toBe(code)
    }

    // One line: the encoded parameter redacts while the code fragment beside it survives.
    expect(redactSecrets('foo?%74oken=XyZ987 status?code=404', []))
      .toBe('foo?%74oken=[redacted] status?code=404')
  })

  it('narrows path-like tokens and ;-separated names so code is never over-redacted (v0.5.2 L7)', () => {
    // A token that merely contains a `/` is not a path-like query token, and outside a real
    // path an unambiguous secret name needs a `?`/`&`/`#` separator on a host- or
    // identifier-shaped token — never a `;` statement separator and never a token opening with
    // code punctuation.
    for (const code of [
      'x=a/b;code=5;y=2',
      'return n/2?code=1:0',
      'if (x?token=1 : 2)',
      'let a;token=next()',
      'a;password=input()',
    ]) {
      expect(redactUrlCredentials(code), code).toBe(code)
      expect(redactSecrets(code, []), code).toBe(code)
    }

    // Real query tokens of every shape still redact: scheme URLs (including `;`-separated
    // params), relative paths, host:port paths, Markdown links, bare host queries and
    // percent-encoded names.
    const forms: Array<[string, string]> = [
      ['https://h/x?token=SECRET', 'https://h/x?token=[redacted]'],
      ['https://h/x;token=SECRET', 'https://h/x;token=[redacted]'],
      ['GET /oauth/cb?code=SECRET HTTP/1.1', 'GET /oauth/cb?code=[redacted] HTTP/1.1'],
      ['./cb?key=SECRET', './cb?key=[redacted]'],
      ['../cb?key=SECRET', '../cb?key=[redacted]'],
      ['www.h.com/cb?code=SECRET', 'www.h.com/cb?code=[redacted]'],
      ['host:8080/x?token=SECRET', 'host:8080/x?token=[redacted]'],
      ['host:8080?apikey=SECRET', 'host:8080?apikey=[redacted]'],
      ['[link](/cb?code=SECRET)', '[link](/cb?code=[redacted])'],
      ['redirect_uri=/cb?access_token=SECRET', 'redirect_uri=/cb?access_token=[redacted]'],
      ['cfg?jwt=SECRET', 'cfg?jwt=[redacted]'],
      ['x=1&%74oken=SECRET', 'x=1&%74oken=[redacted]'],
      ['/cb?%61ccess_token=SECRET', '/cb?%61ccess_token=[redacted]'],
    ]
    for (const [form, expected] of forms) {
      expect(redactUrlCredentials(form), form).toBe(expected)
      expect(redactSecrets(form, []), form).toBe(expected)
      // Redacting twice is a no-op.
      expect(redactUrlCredentials(expected), form).toBe(expected)
    }

    // A real query beside code on the same line is handled independently.
    expect(redactUrlCredentials('x=a/b;code=5 then /cb?code=SECRET'))
      .toBe('x=a/b;code=5 then /cb?code=[redacted]')
    expect(redactUrlCredentials('let a;token=next() https://h/x?token=SECRET'))
      .toBe('let a;token=next() https://h/x?token=[redacted]')
  })

  it('keeps the path-scoped query scan linear on 200k characters (v0.4.5 L12)', () => {
    const relative = 'GET /oauth/cb?code=SECRET host:8080/x?token=SECRET '.repeat(4_000)
    const slashRun = `${'/'.repeat(200_000)}`
    const oneBigValue = `/x?key=${'a'.repeat(200_000)}`
    const manySeparators = `/x?${'a=&'.repeat(70_000)}`
    expect(relative.length).toBeGreaterThanOrEqual(200_000)
    expect(slashRun.length).toBeGreaterThanOrEqual(200_000)
    expect(oneBigValue.length).toBeGreaterThanOrEqual(200_000)
    expect(manySeparators.length).toBeGreaterThanOrEqual(200_000)
    const started = performance.now()
    expect(redactUrlCredentials(relative))
      .toBe(relative.replaceAll('code=SECRET', 'code=[redacted]').replaceAll('token=SECRET', 'token=[redacted]'))
    expect(redactUrlCredentials(slashRun)).toBe(slashRun)
    expect(redactUrlCredentials(oneBigValue)).toBe('/x?key=[redacted]')
    expect(redactUrlCredentials(manySeparators)).toBe(manySeparators)
    expect(performance.now() - started).toBeLessThan(ciBudget(50, 250))
  })

  it('keeps the percent-encoded query scan linear on 200k characters (v0.4.5 M1)', () => {
    // Every input here trips the pre-scan through a percent escape or an encoded name, which
    // is the path that used to be skipped: the scan, the token cut and the per-token decode
    // all stay single linear passes.
    const code = 'status?code=404 foo.c;sig=SIGSEGV ts=4;key=val a&key=b '.repeat(4_000)
    const encoded = 'foo?%74oken=XyZ987 cfg?apikey=XyZ987 '.repeat(6_000)
    const escapes = '%41%42%43=1 '.repeat(18_000)
    const oneBig = `${'x'.repeat(200_000)}=1&%74oken=abc`
    expect(code.length).toBeGreaterThanOrEqual(200_000)
    expect(encoded.length).toBeGreaterThanOrEqual(200_000)
    expect(escapes.length).toBeGreaterThanOrEqual(200_000)
    expect(oneBig.length).toBeGreaterThanOrEqual(200_000)
    // The tightest probe is a percent escape at the very end of a 200k token: the pre-scan
    // cannot answer until it has walked the whole text, once.
    const tailEscape = `${'a=1&'.repeat(50_000)}x=1&%74oken=abc`
    expect(tailEscape.length).toBeGreaterThanOrEqual(200_000)
    const started = performance.now()
    expect(redactUrlCredentials(code)).toBe(code)
    expect(redactUrlCredentials(encoded)).toBe(encoded.replaceAll('XyZ987', '[redacted]'))
    expect(redactUrlCredentials(escapes)).toBe(escapes)
    expect(redactUrlCredentials(oneBig)).toBe(oneBig.replace('%74oken=abc', '%74oken=[redacted]'))
    expect(redactUrlCredentials(tailEscape)).toBe(tailEscape.replace('&%74oken=abc', '&%74oken=[redacted]'))
    expect(performance.now() - started).toBeLessThan(ciBudget(150, 500))
  })

  it('detects and redacts horizontal/unicode whitespace inside user:pass@ userinfo (Round 3 follow-up)', () => {
    // WHATWG `new URL` strips tabs and a terminal cannot show NBSP/U+2028/U+3000/BOM either, so
    // a userinfo carrying a `:` password separator and split by them is still a credential —
    // and must be redacted, not leaked.
    const forms: Array<[string, string]> = [
      ['https://u:SE\tCRET@host', 'https://[redacted]@host'],
      ['https://u:SE\u00a0CRET@host', 'https://[redacted]@host'],
      ['https://u:SE\u2028CRET@host', 'https://[redacted]@host'],
      ['https://u:SE\u3000CRET@host', 'https://[redacted]@host'],
      ['https://u\u00a0:SECRET@host', 'https://[redacted]@host'],
      ['https://u\u2028:SECRET@host', 'https://[redacted]@host'],
      ['git+https://u:SE\tCRET@host', 'git+https://[redacted]@host'],
      ['https:/\\u:SE\tCRET@host', 'https:/\\[redacted]@host'],
    ]
    for (const [form, expected] of forms) {
      expect(urlHasCredentials(form), JSON.stringify(form)).toBe(true)
      expect(redactUrlCredentials(form), JSON.stringify(form)).toBe(expected)
      const scanned = redactSecrets(`clone ${form} now`, [])
      expect(scanned, JSON.stringify(form)).not.toContain('SE')
      expect(scanned, JSON.stringify(form)).not.toContain('CRET')
      // Redaction is idempotent for these shapes too.
      expect(redactUrlCredentials(expected), JSON.stringify(form)).toBe(expected)
    }
    // A plain space still separates prose: a URL and an unrelated address are not spliced.
    expect(redactUrlCredentials('https://host and user@example.com')).toBe('https://host and user@example.com')
    expect(urlHasCredentials('https://host and user@example.com')).toBe(false)
  })

  it('never matches across newlines or bare-userinfo whitespace (R8-M1)', () => {
    // This redactor runs over multi-line transcripts, `/export` Markdown, TSVs and logs. The
    // old `[^ /?#]+` userinfo class swallowed a newline (or a tab) and turned an unrelated
    // `@`-handle or address on the next line into a redacted "userinfo" — corrupting
    // dependency lists and contacts. A bare userinfo (no `:` password separator) now admits
    // no whitespace at all, and no shape admits CR or LF.
    for (const text of [
      'https://nodejs.org\n@types/node',
      'https://example.com\nalice@example.com',
      'https://example.com\talice@example.com',
      'https://example.com\r\nalice@example.com',
      '# deps\nhttps://nodejs.org\n@types/node\n@types/jest\nalice@example.com\n',
      'see https://example.com:notes\n@alice is the maintainer',
    ]) {
      expect(redactSecrets(text, []), JSON.stringify(text)).toBe(text)
      expect(redactUrlCredentials(text), JSON.stringify(text)).toBe(text)
    }
    // None of those is a credential either: the `@` is on another line (or after a tab).
    for (const text of [
      'https://nodejs.org\n@types/node',
      'https://example.com\nalice@example.com',
      'https://example.com\talice@example.com',
    ]) {
      expect(urlHasCredentials(text), JSON.stringify(text)).toBe(false)
    }
    // A `user:pass@` split by a newline/space is still CREDENTIAL-SHAPED to WHATWG `new URL`
    // (which strips the newline), so `urlHasCredentials` must say so even though redaction
    // refuses to edit multi-line text.
    expect(urlHasCredentials('https://u:SE\nCRET@host')).toBe(true)
    expect(urlHasCredentials('https://u:SE\rCRET@host')).toBe(true)
    expect(urlHasCredentials('https://u:SE\tCRET@host')).toBe(true)
    expect(redactUrlCredentials('https://u:SE\tCRET@host')).toBe('https://[redacted]@host')
    expect(redactSecrets('clone https://u:SE\tCRET@host now', [])).toBe('clone https://[redacted]@host now')
    expect(redactUrlCredentials('https://u:SE\nCRET@host')).toBe('https://u:SE\nCRET@host')
    // The newline-split password still does not leak into a single-line redaction.
    expect(redactSecrets('https://u:SE\nCRET@host', [])).toBe('https://u:SE\nCRET@host')
    // Real userinfo is still redacted in all its forms.
    expect(redactUrlCredentials('ssh://git@host/r.git')).toBe('ssh://[redacted]@host/r.git')
    expect(redactUrlCredentials('ssh://user@foo:SECRET@evil.com/r.git')).toBe('ssh://[redacted]@evil.com/r.git')
    expect(redactUrlCredentials('https://TOKEN@host/r.git')).toBe('https://[redacted]@host/r.git')
  })

  it('stays linear on 200k multi-line text and repeated "+" tokens (R8-M1)', () => {
    const blob = 'a'.repeat(200_000)
    const lines = 'https://nodejs.org\n@types/node\nalice@example.com\n'.repeat(4_800)
    const userinfo = 'https://u:SE\tCRET@host '.repeat(8_000)
    const tricky = `${'a+'.repeat(30)}@`
    expect(lines.length).toBeGreaterThanOrEqual(200_000)
    expect(userinfo.length).toBeGreaterThanOrEqual(180_000)
    const started = performance.now()
    expect(redactUrlCredentials(blob)).toBe(blob)
    expect(redactUrlCredentials(lines)).toBe(lines)
    expect(redactSecrets(lines, [])).toBe(lines)
    expect(redactUrlCredentials(userinfo)).toBe('https://[redacted]@host '.repeat(8_000))
    expect(redactUrlCredentials(tricky)).toBe(tricky)
    expect(performance.now() - started).toBeLessThan(ciBudget(50, 250))
    const hasStarted = performance.now()
    expect(urlHasCredentials(blob)).toBe(false)
    expect(urlHasCredentials(tricky)).toBe(false)
    expect(urlHasCredentials('https://u:SE\tCRET@host')).toBe(true)
    expect(urlHasCredentials('https://u:SE\nCRET@host')).toBe(true)
    expect(performance.now() - hasStarted).toBeLessThan(ciBudget(50, 250))
  })

  it('keeps the wide query value class linear on 200k characters (Round 3 follow-up)', () => {
    const longValue = `https://h/x?token=${'a'.repeat(200_000)}`
    // One token whose value is nearly all punctuation: the trailing-punctuation trim must stay
    // linear rather than rescan the run.
    const punctuation = `https://h/x?token=${'!'.repeat(199_999)}x`
    const repeats = 'https://h/x?token=a|b&state=1 '.repeat(7_000)
    const started = performance.now()
    expect(redactUrlCredentials(longValue)).toBe('https://h/x?token=[redacted]')
    expect(redactUrlCredentials(punctuation)).toBe('https://h/x?token=[redacted]')
    expect(redactUrlCredentials(repeats)).toBe(repeats.replaceAll('token=a|b', 'token=[redacted]'))
    expect(performance.now() - started).toBeLessThan(ciBudget(50, 250))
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
    expect(performance.now() - started).toBeLessThan(ciBudget(50, 250))
  })

  it('redacts a 100k-character non-URL blob in linear time (no catastrophic backtracking)', () => {
    const blob = 'a'.repeat(100_000)
    const started = performance.now()
    expect(redactSecrets(blob, [])).toBe(blob)
    expect(redactUrlCredentials(blob)).toBe(blob)
    expect(urlHasCredentials(blob)).toBe(false)
    expect(performance.now() - started).toBeLessThan(ciBudget(100, 400))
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
    expect(performance.now() - started).toBeLessThan(ciBudget(50, 250))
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
  const spawnTarget = (env: Record<string, string> = {}): ResolvedProfile => ({
    name: 'stub', dshProfile: 'stub', dshHome: '/home/someone/.dsh', cwd: '/repo', patches: [], env,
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

describe('streaming secret redaction (createStreamingSecretRedactor)', () => {
  /** Every chunk sequence one string can produce: 1-char streaming plus every 2-chunk split. */
  function streamings(text: string, secrets: readonly string[]): string[][] {
    const runs: string[][] = []
    const oneChar = createStreamingSecretRedactor(() => secrets)
    const charChunks: string[] = []
    for (const ch of text) {
      const out = oneChar.push(ch)
      if (out.length > 0) charChunks.push(out)
    }
    const charTail = oneChar.flush()
    if (charTail.length > 0) charChunks.push(charTail)
    runs.push(charChunks)
    for (let cut = 1; cut < text.length; cut += 1) {
      const redactor = createStreamingSecretRedactor(() => secrets)
      const chunks: string[] = []
      const head = redactor.push(text.slice(0, cut))
      if (head.length > 0) chunks.push(head)
      const rest = redactor.push(text.slice(cut))
      if (rest.length > 0) chunks.push(rest)
      const tail = redactor.flush()
      if (tail.length > 0) chunks.push(tail)
      runs.push(chunks)
    }
    return runs
  }

  /** Assert every streaming split yields the exact redacted text and never leaks a fragment. */
  function expectStreamSafe(text: string, secrets: readonly string[], forbidden: readonly string[] = []): void {
    const expected = redactSecrets(text, secrets)
    const leaks = [...secrets, ...forbidden]
    for (const chunks of streamings(text, secrets)) {
      expect(chunks.join('')).toBe(expected)
      for (const chunk of chunks) {
        for (const leak of leaks) {
          expect(chunk.includes(leak), `${JSON.stringify(chunk)} leaked ${JSON.stringify(leak)}`).toBe(false)
        }
      }
    }
  }

  it('never leaks an env secret split across any chunk boundary', () => {
    expectStreamSafe('prefix TESTSECRET0123456789 suffix', ['TESTSECRET0123456789'])
    expectStreamSafe('TEST_API_KEY=TESTSECRET0123456789', ['TESTSECRET0123456789'])
    expectStreamSafe('end TESTSECRET0123456789', ['TESTSECRET0123456789'])
    expectStreamSafe('start TESTSECRET0123456789', ['TESTSECRET0123456789'])
    expectStreamSafe('TESSECRET', ['TESSECRET'])
  })

  it('holds a secret containing spaces or punctuation across every boundary', () => {
    const secret = 'ab cd ef gh'
    expectStreamSafe(`x ${secret} y`, [secret])
    expectStreamSafe(`before ${secret}`, [secret])
    expectStreamSafe(`${secret} after`, [secret])
    const punctuated = 'p@ss:w0rd! #1'
    expectStreamSafe(`url=u:${punctuated}@host/x`, [punctuated])
  })

  it('handles overlapping secrets and prefix-related values', () => {
    expectStreamSafe('x abcd1234 y', ['abcd', 'abcd1234'])
    expectStreamSafe('x abcd1234 y', ['abcdef', 'abcd'])
    expectStreamSafe('x abcdefgh y', ['abcd', 'abcdefgh'])
    // A complete secret that another hold would cut through stays whole.
    expectStreamSafe('x ab cdX y', ['ab cd'])
  })

  it('neutralises split token shapes at every boundary', () => {
    const cases: Array<[string, string[]]> = [
      ['use sk-abcdefghijk here', ['sk-abcdefghijk', 'abcdefghijk', 'sk-abc']],
      ['pk-abcdefghijk', ['pk-abcdefghijk', 'abcdefghijk']],
      ['ghp_abcdefgh12345678 end', ['ghp_abcdefgh12345678', 'abcdefgh12345678']],
      ['github_pat_abcdefgh12345678 end', ['github_pat_abcdefgh12345678', 'abcdefgh12345678']],
      ['foo-sk-abcdefghijk end', ['sk-abcdefghijk', 'abcdefghijk']],
      ['xoxb-1234567890abc tail', ['xoxb-1234567890abc', '1234567890abc']],
    ]
    for (const [text, forbidden] of cases) expectStreamSafe(text, [], forbidden)
  })

  it('neutralises a split Authorization: Bearer header, plain and JSON-quoted', () => {
    expectStreamSafe('headers: Authorization: Bearer SECRETTOKEN123 end', [], ['SECRETTOKEN123', 'Bearer SECRET'])
    expectStreamSafe('{"Authorization": "Bearer SECRETTOKEN123"}', [], ['SECRETTOKEN123'])
    expectStreamSafe('Authorization: Bearer tokenwith spaces', [], ['tokenwith'])
    expectStreamSafe("'Authorization': 'Bearer secretTOKEN999'", [], ['secretTOKEN999'])
  })

  it('neutralises split URL credentials, loose userinfo and sensitive query params', () => {
    expectStreamSafe('see https://user:pass@host/path ok', [], ['user:pass', 'pass@host'])
    expectStreamSafe('https:user:pass@host', [], ['user:pass'])
    expectStreamSafe('https://u:SE\tCRET@host', [], ['CRET', 'SE\tCRET'])
    expectStreamSafe('https://h/x?access_token=SECRETVALUE more', [], ['SECRETVALUE'])
    expectStreamSafe('x?token=QUERYVALUE&y=1', [], ['QUERYVALUE'])
    expectStreamSafe('open https://h/x?api_key=KEY', [], ['api_key=KEY'])
  })

  it('flush emits the held line once, redacted, and clears the buffer', () => {
    // Line-buffered: a partial line is held until its newline or flush, so no half secret is
    // ever emitted (v0.7.0 Pass 1).
    const redactor = createStreamingSecretRedactor(() => ['SECRET0123456789'])
    expect(redactor.push('hello SECRET')).toBe('')
    expect(redactor.push('0123456789')).toBe('')
    expect(redactor.flush()).toBe('hello [redacted]')
    expect(redactor.flush()).toBe('')
    expect(redactor.push('')).toBe('')
  })

  it('reads the secret list lazily on every push and flush', () => {
    let secrets: readonly string[] = []
    const redactor = createStreamingSecretRedactor(() => secrets)
    expect(redactor.push('plain SECRETVALUE tail')).toBe('')
    secrets = ['SECRETVALUE']
    expect(redactor.push('SECRETVALUE')).toBe('')
    expect(redactor.flush()).toBe('plain [redacted] tail[redacted]')
  })

  it('streams a 16,000-character whitespace-free run incrementally in linear time (v0.6.5 N15)', () => {
    const text = 'x'.repeat(16_000)
    for (const secrets of [[], ['SECRET0123456789']]) {
      const redactor = createStreamingSecretRedactor(() => secrets)
      let out = ''
      let emittedDuringPush = 0
      const started = performance.now()
      for (const ch of text) {
        const piece = redactor.push(ch)
        emittedDuringPush += piece.length
        out += piece
      }
      out += redactor.flush()
      const elapsed = performance.now() - started
      expect(out).toBe(text)
      // Line-buffered: the over-8 KiB ordinary line is flushed during push down to its bounded
      // tail, so most of the run leaves before flush while the remainder is only the tail.
      expect(emittedDuringPush).toBeGreaterThan(8_000)
      expect(elapsed).toBeLessThan(ciBudget(150, 600))
    }
  })

  it('bounds an unresolved ambiguous credential stream and leaks none of it (v0.6.5 N15)', () => {
    const cases: Array<[string, string]> = [
      [`sk-${'a'.repeat(16_000)}`, 'a'.repeat(50)],
      [`Authorization: Bearer ${'q'.repeat(16_000)}`, 'q'.repeat(50)],
      [`https://user:${'p'.repeat(16_000)}`, 'p'.repeat(50)],
      [`https://h/x?access_token=${'z'.repeat(16_000)}`, 'z'.repeat(50)],
    ]
    for (const [stream, forbidden] of cases) {
      const redactor = createStreamingSecretRedactor(() => [])
      let out = ''
      const started = performance.now()
      for (const ch of stream) out += redactor.push(ch)
      out += redactor.flush()
      const elapsed = performance.now() - started
      expect(out.includes(forbidden), `${stream.slice(0, 32)} leaked its token body`).toBe(false)
      expect(out.length).toBeLessThan(stream.length)
      expect(elapsed).toBeLessThan(ciBudget(300, 1_000))
    }
  })

  it('resumes cleanly after a delimiter ends a suppressed ambiguous token (v0.6.5 N15)', () => {
    const redactor = createStreamingSecretRedactor(() => [])
    let out = ''
    for (const ch of `sk-${'a'.repeat(8_300)} tail here`) out += redactor.push(ch)
    out += redactor.flush()
    expect(out.includes('a'.repeat(50))).toBe(false)
    expect(out.endsWith(' tail here')).toBe(true)
  })

  it('redacts the whole overflowing ambiguous region even when an earlier substring matched (v0.6.5 review)', () => {
    // `sk-1234567890` matches TOKEN_SHAPE, so redacting the buffer redacted only that prefix
    // and emitted the password tail `.MY_REAL_PASS_aaaa…` verbatim. Overflow must never emit
    // raw pending: one `[redacted]` covers the whole unresolved region.
    const stream = `https://user:sk-1234567890.MY_REAL_PASS_${'a'.repeat(8200)}@host `
    const redactor = createStreamingSecretRedactor(() => [])
    let out = ''
    for (const ch of stream) out += redactor.push(ch)
    out += redactor.flush()
    expect(out.includes('MY_REAL_PASS')).toBe(false)
    expect(out.includes('a'.repeat(50))).toBe(false)
    expect(out.includes('[redacted]')).toBe(true)
    expect(out.endsWith(' ')).toBe(true)
  })

  it('keeps suppressing a URL userinfo past quotes until whitespace (v0.6.5 review)', () => {
    // `"` does not terminate URL_USERINFO_SOURCE: suppression ending at a quote leaked the
    // rest of the userinfo (`"SECRET_AFTER_QUOTE@host`).
    const stream = `https://user:${'a'.repeat(8200)}"SECRET_AFTER_QUOTE@host `
    const redactor = createStreamingSecretRedactor(() => [])
    let out = ''
    for (const ch of stream) out += redactor.push(ch)
    out += redactor.flush()
    expect(out.includes('SECRET_AFTER_QUOTE')).toBe(false)
    expect(out.includes('a'.repeat(50))).toBe(false)
    expect(out.includes('[redacted]')).toBe(true)
    expect(out.endsWith(' ')).toBe(true)
  })

  it('keeps a www. path-like prefix so query secrets stay redacted past long hostnames (v0.6.5 review)', () => {
    const text = `www.${'a'.repeat(65)}.com/cb?code=OAUTH_SECRET_123 `
    const expected = redactSecrets(text, [])
    expect(expected).toContain('code=[redacted]')
    for (const chunks of streamings(text, [])) {
      expect(chunks.join('')).toBe(expected)
      for (const chunk of chunks) {
        expect(chunk.includes('OAUTH_SECRET_123'), JSON.stringify(chunk)).toBe(false)
      }
    }
    // The same host long enough to hit the ambiguous cap stays bounded and leaks nothing.
    const long = `www.${'a'.repeat(9000)}.com/cb?code=OAUTH_SECRET_123 `
    const redactor = createStreamingSecretRedactor(() => [])
    let out = ''
    for (const ch of long) out += redactor.push(ch)
    out += redactor.flush()
    expect(out.includes('OAUTH_SECRET_123')).toBe(false)
    expect(out.includes('a'.repeat(50))).toBe(false)
    expect(out.includes('[redacted]')).toBe(true)
  })

  it('never splits a configured secret across the bounded lookback cut (v0.6.6 G04)', () => {
    // The lookback fast path emits ordinary whitespace-free text 64 characters at a time.
    // A configured secret sitting across that cut used to be sliced so neither half matched
    // `redactSecrets`. Every offset around the cut — padded to 60 characters on the right so
    // the cut lands inside the secret — must still redact the whole literal.
    const secret = 'TESTSECRET0123456789'
    const secrets = [secret]
    const fragments = ['TESTSECRET', '0123456789', secret]
    for (let prefix = 40; prefix <= 64; prefix += 1) {
      const text = `${'x'.repeat(prefix)}${secret}${'x'.repeat(60)}`
      const expected = redactSecrets(text, secrets)
      expect(expected).not.toContain('TESTSECRET')
      // One push and 1-character pushes both deliver the exact redacted text.
      const whole = createStreamingSecretRedactor(() => secrets)
      const single = whole.push(text) + whole.flush()
      expect(single, `prefix ${prefix} (single push)`).toBe(expected)
      expect(single, `prefix ${prefix} (single push)`).not.toContain('TESTSECRET')
      const char = createStreamingSecretRedactor(() => secrets)
      let out = ''
      const chunks: string[] = []
      for (const ch of text) {
        const piece = char.push(ch)
        if (piece.length > 0) chunks.push(piece)
        out += piece
      }
      const tail = char.flush()
      if (tail.length > 0) chunks.push(tail)
      out += tail
      expect(out, `prefix ${prefix} (1-char pushes)`).toBe(expected)
      for (const chunk of chunks) {
        for (const fragment of fragments) {
          expect(chunk.includes(fragment), `prefix ${prefix}: ${JSON.stringify(chunk)} leaked ${fragment}`).toBe(false)
        }
      }
    }
    // The bounded window check keeps the lookback fast path linear: a 16,000-character
    // single-char stream with a configured secret at the cut still finishes quickly.
    const long = `${'x'.repeat(50)}${secret}${'x'.repeat(16_000)}`
    const redactor = createStreamingSecretRedactor(() => secrets)
    const started = performance.now()
    let out = ''
    for (const ch of long) out += redactor.push(ch)
    out += redactor.flush()
    const elapsed = performance.now() - started
    expect(out).toBe(redactSecrets(long, secrets))
    expect(out).not.toContain('TESTSECRET')
    expect(elapsed).toBeLessThan(ciBudget(200, 800))
  })

  it('keeps a URL credential suppressed past a tab after overflow (v0.6.6 G05)', () => {
    // WHATWG `new URL` strips tabs from a password, so `urlHoldStart` keeps a tab inside a
    // URL candidate. Overflow suppression used to end at any `\s` (including `\t`) and then
    // emitted `\tPRIVATE@host` verbatim; URL ambiguity must suppress until non-tab whitespace.
    const text = `https://u:${'a'.repeat(8_300)}\tPRIVATE@host `
    const forbidden = ['PRIVATE', '@host', 'PRIVATE@host', 'a'.repeat(50)]
    const charStream = createStreamingSecretRedactor(() => [])
    let out = ''
    const chunks: string[] = []
    for (const ch of text) {
      const piece = charStream.push(ch)
      if (piece.length > 0) chunks.push(piece)
      out += piece
    }
    const tail = charStream.flush()
    if (tail.length > 0) chunks.push(tail)
    out += tail
    for (const chunk of chunks) {
      for (const leak of forbidden) {
        expect(chunk.includes(leak), `${JSON.stringify(chunk)} leaked ${JSON.stringify(leak)}`).toBe(false)
      }
    }
    expect(out).toContain('[redacted]')
    expect(out.endsWith(' ')).toBe(true)
    // The overflow may land in any single chunk, including one carrying the tab and the
    // secret suffix: no delivered piece may leak the credential.
    for (const cut of [8_290, 8_310, 8_315, 8_318, 8_323, text.length - 1]) {
      const redactor = createStreamingSecretRedactor(() => [])
      const pieces: string[] = []
      const head = redactor.push(text.slice(0, cut))
      if (head.length > 0) pieces.push(head)
      const rest = redactor.push(text.slice(cut))
      if (rest.length > 0) pieces.push(rest)
      const end = redactor.flush()
      if (end.length > 0) pieces.push(end)
      for (const piece of pieces) {
        for (const leak of forbidden) {
          expect(piece.includes(leak), `cut ${cut}: ${JSON.stringify(piece)} leaked ${JSON.stringify(leak)}`).toBe(false)
        }
      }
      expect(pieces.join('')).toContain('[redacted]')
    }
  })

  it('keeps long-token continuation context exact across mid-token cuts (v0.6.5 N15)', () => {
    const cases: Array<[string, string[]]> = [
      [`${'x'.repeat(300)}?access_token=SECRETVALUE`, []],
      [`(${'x'.repeat(300)}?access_token=SECRETVALUE`, []],
      [`${'x'.repeat(300)}-sk-abcdefghijk tail`, []],
      [`${'x'.repeat(300)}://user:pass@host tail`, []],
      [`${'x'.repeat(300)} SECRETVALUE tail`, ['SECRETVALUE']],
    ]
    for (const [text, secrets] of cases) {
      const expected = redactSecrets(text, secrets)
      const redactor = createStreamingSecretRedactor(() => secrets)
      let out = ''
      for (const ch of text) out += redactor.push(ch)
      out += redactor.flush()
      expect(out, JSON.stringify(text.slice(0, 40))).toBe(expected)
    }
  })
})
