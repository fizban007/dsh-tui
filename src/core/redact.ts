const SECRET_KEY = /(key|token|secret|password|passwd|auth|credential)/i
/** A value that is plainly a filesystem path, not a credential (an inherited `SSH_AUTH_SOCK`, say). */
const PATH_VALUE = /^(?:\/|~\/|\.{1,2}\/|[A-Za-z]:\\)/
/**
 * The userinfo of a `scheme://userinfo@host` URL, in two shapes:
 *
 * - `user:pass@` — a userinfo carrying a `:` password separator. Horizontal and Unicode
 *   whitespace (`\t`, NBSP, U+2028, U+3000, BOM, …) is allowed inside it, because WHATWG
 *   `new URL` strips tabs and a terminal cannot show the rest: `https://u:SE\tCRET@host` is
 *   a credentialed URL and must be redacted like `https://u:SECRET@host`.
 * - `user@` with no colon — no whitespace at all (`[^\s/?#]`), so a host at the end of one
 *   line and an `@`-handle on the next stay separate.
 *
 * Neither shape allows a plain space, CR or LF, and the *username* run of the `user:pass@`
 * shape stops at a tab as well: this redactor runs over multi-line transcripts, `/export`
 * Markdown, TSVs and logs. The old `[^ /?#]+` class swallowed the newline and
 * `https://nodejs.org\n@types/node` became `https://[redacted]@types/node` (and
 * `https://example.com\nalice@example.com` lost the address); a tab in the username run ate
 * a TSV column (`https://x.com\tbob:pw@host\tz` became `https://[redacted]@host\tz`). A tab
 * therefore ends the username (while staying legal inside the password, where WHATWG `new
 * URL` strips it: `https://u:SE\tCRET@host` is still one credential). A newline is never
 * part of a match here; {@link hasWhitespaceSplitPassword} still flags a newline-split
 * `user:pass@` for `urlHasCredentials`.
 *
 * The userinfo run stops only at the authority delimiters (and the whitespace rules above) —
 * never at `@` — so a userinfo that itself contains an `@` (`ssh://user@foo:SECRET@evil.com/r.git`)
 * is matched whole up to the LAST `@` of the authority instead of leaking the password
 * after the first one.
 *
 * The scheme class deliberately omits `+` so a repeated `git+` prefix has one parse (see
 * {@link URL_USERINFO_LOOSE_SOURCE}); the `:` in the password shape is excluded from the
 * username class, so the username run stops at the first colon and cannot backtrack.
 */
const URL_USERINFO_USERINFO = '(?:[^\\r\\n\\t\\x20/?#:]+:[^\\r\\n\\x20/?#]*|[^\\s/?#]+)'

/** `scheme://user[:pass]@host` — see {@link URL_USERINFO_USERINFO} for the whitespace rules. */
const URL_USERINFO_SOURCE =
  `(?<![a-z0-9+.-])([a-z][a-z0-9+.-]*:\\/\\/)(?:${URL_USERINFO_USERINFO})@`

/**
 * The same userinfo for the spellings WHATWG `new URL` accepts without a literal `//`:
 * `https:user:pass@host`, `https:/\user:pass@host`, `https:\\user:pass@host` (special
 * schemes treat `\` as `/`). Only an `http`/`https` base (with any npm `git+` prefixes) can
 * parse a userinfo this way, and each userinfo run is bounded (255/255/512 characters) so a
 * pathological string full of `http:` crumbs cannot go quadratic either.
 *
 * The inner scheme class deliberately omits `+`: a repeated `git+` prefix is `[a-z][a-z0-9.-]*\+`,
 * and allowing `+` inside that run as well gave every `+` in a token like `a+a+a+…@` two ways
 * to be consumed (inside the class, or as the prefix separator), which made a non-matching
 * token backtrack exponentially. Keeping `+` out leaves one way to split each prefix.
 */
const URL_USERINFO_LOOSE_SOURCE =
  '(?<![a-z0-9+.-])((?:[a-z][a-z0-9.-]*\\+)*https?:[\\\\/]*)(?:[^\\r\\n\\t\\x20/?#:]{1,255}:[^\\r\\n\\x20/?#]{0,255}|[^\\s/?#]{1,512})@'

/**
 * Whether `text` holds a `scheme://user:pass@` authority whose userinfo is split by
 * whitespace the redaction regex deliberately refuses to cross (a CR, LF, or plain space
 * would let it merge separate lines or words of a transcript).
 *
 * Only an authority that carries a `:` password separator before its last `@` counts:
 * `https://u:SE\nCRET@host` is a credentialed URL to WHATWG `new URL` (which strips the
 * newline), while `https://nodejs.org\n@types/node` is a host at the end of one line and an
 * `@`-handle on the next and must not be reported as a credential.
 *
 * Linear: the authority scan stops at `/`, `?`, `#`, a plain space or a tab, so the windows
 * of distinct `://` occurrences never overlap. A tab is a boundary (not strippable
 * whitespace like CR/LF here) because it is the TSV column separator: a `bob:pw@host` cell
 * after a tab is a different column, not a userinfo spliced onto the URL before it.
 */
function hasWhitespaceSplitPassword(text: string): boolean {
  let from = text.indexOf('://')
  while (from >= 0) {
    // The same word-start anchor the userinfo regexes use: `://` belongs to a scheme only
    // when the run of scheme characters before it starts with a letter and is not glued to a
    // longer word (`1https://user:pw@host` is not a scheme at all).
    let runStart = from
    while (runStart > 0 && /[a-z0-9+.-]/i.test(text[runStart - 1] ?? '')) runStart -= 1
    if (runStart < from && /^[a-z]/i.test(text[runStart] ?? '')) {
      const start = from + 3
      let lastAt = -1
      for (let index = start; index < text.length; index += 1) {
        const ch = text[index] ?? ''
        if (ch === '/' || ch === '?' || ch === '#' || ch === ' ' || ch === '\t') break
        if (ch === '@') lastAt = index
      }
      if (lastAt > start && text.slice(start, lastAt).includes(':')) return true
    }
    from = text.indexOf('://', from + 1)
  }
  return false
}

/** Anchored single-match testers (no `g`: a shared global regex carries `lastIndex`). */
const URL_USERINFO_TEST = new RegExp(URL_USERINFO_SOURCE, 'i')
const URL_USERINFO_LOOSE_TEST = new RegExp(URL_USERINFO_LOOSE_SOURCE, 'i')

export interface SecretScanOptions {
  /** Ignore values that are filesystem paths (used when scanning an inherited environment). */
  skipPaths?: boolean
}

/** Values from an env that look like credentials (redacted from diagnostics), longest first. */
export function secretValues(env: Record<string, string | undefined>, options: SecretScanOptions = {}): string[] {
  const found = new Set<string>()
  for (const [key, value] of Object.entries(env)) {
    if (typeof value !== 'string' || value.length < 4) continue
    if (!SECRET_KEY.test(key)) continue
    if (options.skipPaths === true && PATH_VALUE.test(value)) continue
    found.add(value)
  }
  return [...found].sort((left, right) => right.length - left.length)
}

/**
 * Credential values of an environment exactly as given — no merging. Pass the very
 * object a child is spawned with so anything the launcher adds to it is covered too.
 */
export function environmentSecretValues(env: NodeJS.ProcessEnv | Record<string, string | undefined>): string[] {
  return secretValues(env, { skipPaths: true })
}

/**
 * Credential values of the effective child environment: what the spawned `dsh`
 * actually receives — the inherited process environment plus the target's own env.
 * Scanning only `target.env` misses an inherited `GITHUB_TOKEN` or `*_API_KEY`.
 *
 * Prefer {@link environmentSecretValues} over the object the child is spawned with
 * (`dshProcessEnv(target)`): this helper re-merges process env + target env, so a
 * key the launcher itself adds would be left out.
 */
export function effectiveSecretValues(targetEnv: Record<string, string> = {}, base: NodeJS.ProcessEnv = process.env): string[] {
  return environmentSecretValues({ ...base, ...targetEnv })
}

/** `git+https://…`, `git+git+https://…`: npm's shorthand for the URL underneath. */
function stripGitPrefixes(token: string): string {
  let out = token
  while (/^git\+/i.test(out)) out = out.slice('git+'.length)
  return out
}

/**
 * Whether a value embeds URL credentials (`scheme://user[:pass]@host`).
 *
 * Also catches the spellings `new URL(...)` accepts without a literal `//`
 * (`https:user:pass@host`, `https:/\user:pass@host`, `https:\\user:pass@host`) and npm's
 * repeated `git+` prefixes: every whitespace-separated token is parsed with `new URL` (after
 * the prefixes are stripped) and any userinfo counts.
 */
export function urlHasCredentials(value: string): boolean {
  const text = String(value ?? '')
  if (text.length === 0) return false
  if (URL_USERINFO_TEST.test(text) || URL_USERINFO_LOOSE_TEST.test(text)) return true
  // A `user:pass@` whose password is split by a newline/space the redaction regex refuses to
  // cross (`https://u:SE\nCRET@host`) is still a credential to WHATWG `new URL`, which
  // strips the newline — flag it here even though redaction leaves multi-line text alone.
  if (hasWhitespaceSplitPassword(text)) return true
  for (const token of text.split(/\s+/)) {
    if (token.length === 0) continue
    let url: URL
    try {
      url = new URL(stripGitPrefixes(token))
    } catch {
      continue
    }
    if (url.username.length > 0 || url.password.length > 0) return true
  }
  return false
}

/**
 * Sensitive query/fragment parameter names: a token in `?access_token=…` (or an OAuth
 * fragment `#id_token=…`) is as good as one in the userinfo, and error/warning messages
 * print repository URLs. The name is matched exactly (after percent-decoding), so
 * `?monkey=1` never matches `key`.
 */
const SENSITIVE_QUERY_NAMES = [
  'access_token',
  'refresh_token',
  'private_token',
  'x-amz-security-token',
  'x-amz-credential',
  'x-amz-signature',
  'x-goog-signature',
  'x-goog-credential',
  'client_secret',
  'access_key',
  'api_key',
  'api-key',
  'apikey',
  'password',
  'secret',
  'token',
  'id_token',
  'jwt',
  'auth',
  'code',
  'key',
  'sig',
]
const SENSITIVE_QUERY_SET = new Set(SENSITIVE_QUERY_NAMES)

/**
 * Names that are also ordinary words in code and logs, so a `?name=` on them only counts as
 * a query parameter inside a path-like token (see {@link isPathLikeToken}).
 *
 * The unambiguous names above are redacted in any token: `access_token=…` is a credential
 * wherever it appears, while `code`, `key`, `sig` and `auth` are spelled like variables,
 * HTTP statuses and signals (`return a?code=1:2}`, `status?code=404`, `foo.c;sig=SIGSEGV`,
 * `cfg?auth=none`), so they are only trusted after a path.
 */
const AMBIGUOUS_QUERY_NAMES = new Set(['auth', 'code', 'key', 'sig'])

/**
 * Closing punctuation that belongs to the prose around a URL/path, never to a token value:
 * the `)` of a Markdown link, the `]`/`}` of a citation, a trailing `.`/`,`/`!`/`?`. It is
 * trimmed off the end of a matched value and put back verbatim.
 *
 * Trimming walks the string from the end rather than using a `[punct]+$` regex: on a
 * 200k-character run of `!` a trailing-anchored `+$` retries at every offset (quadratic —
 * ~17 s), while this loop is one linear pass.
 */
const CLOSING_VALUE_PUNCTUATION = new Set([')', '.', ',', ';', ':', '!', '?', ']', '}'])

function trimTrailingValuePunctuation(value: string): string {
  let end = value.length
  while (end > 0 && CLOSING_VALUE_PUNCTUATION.has(value[end - 1] ?? '')) end -= 1
  return value.slice(0, end)
}

/**
 * One `?name=value` (or `&`, `#`, `;`-separated) query/fragment parameter.
 *
 * - **Separators** are `?`, `&`, `#` and `;`, so a fragment `#access_token=…`, an OAuth
 *   callback `?code=…&state=…` and a `;`-separated query all match. A `#` ends the value, so
 *   a fragment never swallows the next parameter.
 * - **Names** are read generically (then looked up in `SENSITIVE_QUERY_SET`), with
 *   percent-encoded bytes accepted (`%61ccess_token` decodes to `access_token`). Matching
 *   the name in the callback rather than as a big alternation keeps the scan deterministic.
 * - **Values** run to whitespace, `&`, `#`, `;`, `?`, a quote, `<`, `>` or a backtick. That
 *   includes punctuation a real token may carry (`p@ssw0rd`, `tok:abc`, `!`, `$`, `*`, `,`,
 *   `|`), and the closing punctuation of the surrounding prose is trimmed back out in the
 *   callback — so `?password=p@ssw0rd` is redacted whole while `[docs](https://h/x?token=abc)`
 *   keeps its `)`. `?` ends a value: a second `?` starts a new query, not part of the token.
 *   Brackets are excluded too, which both preserves a citation's closing `]` and keeps the
 *   pass idempotent — an already-redacted `?token=[redacted]` cannot match again (its value
 *   starts with `[`), so redacting twice yields the same text rather than `[redacted]]`.
 * - **Lookbehind** requires a URL/path character right before the separator, so plain prose
 *   (`what ?key=value`) is left alone. `=`, `&`, `]`, `?`, `#` and `;` are in the class so an
 *   empty preceding parameter (`?a=&access_token=…`), a doubled separator (`&&token=…`), an
 *   IPv6 authority (`https://[::1]?token=…`) and `?&token=…` are all anchored.
 *
 * The pattern itself is only ever applied to a URL token (see
 * {@link redactSensitiveQueryParams}), never to whole prose, so a `?code=` in code or a log
 * line is not a query parameter at all.
 *
 * All three constructs are fixed-width or single-character-class runs with no nested
 * quantifier, so the scan stays strictly linear in the input length.
 */
const SENSITIVE_QUERY_PARAM = /(?<=[A-Za-z0-9._~/%+=&\]?#;-])([?&#;])((?:[A-Za-z0-9._-]|%[0-9A-Fa-f]{2})+)=([^\s&#;"'<>?\[\]`]+)/gi

/** The lower-cased parameter name, percent-decoded (`%61ccess_token` → `access_token`). */
function queryParamName(raw: string): string {
  if (!raw.includes('%')) return raw.toLowerCase()
  return raw
    .replace(/%([0-9A-Fa-f]{2})/g, (_match, hex: string) => String.fromCharCode(Number.parseInt(hex, 16)))
    .toLowerCase()
}

/**
 * ASCII whitespace — the boundary a shell, a terminal line or a TSV cell is split on. Used to
 * cut the text into tokens before the query scan, so each URL is redacted as a URL rather
 * than as a slice of prose.
 */
const TEXT_TOKEN_SEPARATOR = /([ \t\r\n\f\v]+)/

/**
 * A cheap pre-scan for the unambiguous parameter names (plus the `x-amz-`/`x-goog-` families):
 * when none of them appears anywhere in the text and the text carries no `/`, no token can be
 * redacted, so the token cut and the query regex are skipped entirely.
 *
 * `api[_-]?key` covers the undecorated `apikey` spelling beside `api_key` and `api-key`. A
 * percent escape hides a name's clear spelling from this scan (`%74oken` is `token`), so any
 * `%XX` sequence also trips it: the escape is only a trigger, and the per-token decode in
 * {@link queryParamName} still decides whether the name is sensitive.
 */
const UNIQUE_QUERY_NAME_SCAN = /access_token|refresh_token|private_token|id_token|client_secret|access_key|api[_-]?key|x-amz-|x-goog-|password|secret|token|jwt|%[0-9A-Fa-f]{2}/i

/**
 * A token that carries a path in front of its query/fragment. Only an actual path shape
 * counts — not any token that happens to contain a `/` somewhere:
 *
 * - a URL with a scheme (`scheme://host/path?…`, including inside prose punctuation such as
 *   a wrapping backtick or `(https://…)`);
 * - a root- or dot-relative path (`/oauth/cb?code=…`, `./cb?key=…`, `../cb?key=…`);
 * - a scheme-less host path (`www.h.com/cb?code=…`, `host:8080/x?token=…`);
 * - a Markdown link destination (`[link](/cb?token=…)`).
 *
 * The prefix tested is the part before the first `?`, `#` or `;`. Ordinary code that merely
 * contains a slash — `x=a/b;code=5;y=2`, `return n/2?code=1:0` — is not a path: its prefix
 * starts with neither `/`, `./`, `www.`, a host path nor a scheme, so a generic parameter
 * name in it stays a word rather than a query parameter.
 */
const IDENTIFIER_START = /^[A-Za-z0-9]/

/** `host:port/`, `www.`, `./`, `../` or a root path. */
const PATH_PREFIX = /^(?:[A-Za-z0-9._~-]+:\d{1,5}\/|www\.|\.\.?\/|\/)/i

/** A Markdown link destination opener: `[label](`, whose destination is a path. */
const MARKDOWN_LINK_PREFIX = /^\[[^\]\n]*\]\(/

function isPathLikeToken(token: string): boolean {
  let cut = token.length
  for (const separator of ['?', '#', ';']) {
    const at = token.indexOf(separator)
    if (at >= 0 && at < cut) cut = at
  }
  const prefix = token.slice(0, cut)
  if (prefix.includes('://')) return true
  return PATH_PREFIX.test(prefix) || MARKDOWN_LINK_PREFIX.test(prefix)
}

function replaceSensitiveQueryParam(
  pathLike: boolean,
  queryShaped: boolean,
  match: string,
  separator: string,
  name: string,
  value: string,
): string {
  const key = queryParamName(name)
  if (!SENSITIVE_QUERY_SET.has(key)) return match
  if (AMBIGUOUS_QUERY_NAMES.has(key)) {
    // A generic name (`code`, `key`, `sig`, `auth`) is a query parameter only in a path-like
    // token; elsewhere it is a word in code or a log line (`status?code=404`).
    if (!pathLike) return match
  } else if (!pathLike) {
    // An unambiguous name outside a path (`cfg?jwt=…`, `host:8080?apikey=…`,
    // `redirect_uri=/cb?access_token=…`, `x=1&%74oken=…`) is still a query parameter, but
    // only behind a real query separator on a token that starts like a host or an
    // identifier. A `;`-separated `name=value` in a non-path token is a statement
    // (`let a;token=next()`, `a;password=input()`), and a token opening with code
    // punctuation (`if (x?token=1 : 2)`) is an expression, not a query.
    if (separator === ';' || !queryShaped) return match
  }
  const trimmed = trimTrailingValuePunctuation(value)
  // A value made only of closing punctuation (`?token=)`) names no secret: leave it.
  if (trimmed.length === 0) return match
  return `${separator}${name}=[redacted]${value.slice(trimmed.length)}`
}

/**
 * Replace the value of every sensitive query/fragment parameter with `[redacted]`.
 *
 * The rules that decide what is a query parameter:
 *
 * - **Path-like tokens** (`scheme://…`, `/…`, `./…`, `../…`, `www.…`, `host:8080/…`,
 *   `[label](…)`, see {@link isPathLikeToken}) may carry any sensitive name behind any query
 *   separator — `?`, `&`, `#` or `;`.
 * - **Generic names** (`code`, `key`, `sig`, `auth`) outside a path-like token are words in
 *   code or a log line, not query parameters (`return a?code=1:2}`, `x=1;code=5;y=2`,
 *   `x=a/b;code=5;y=2`, `return n/2?code=1:0`, `status?code=404`, `foo.c;sig=SIGSEGV`,
 *   `ts=4;key=val`, `a&key=b`, `cfg?auth=none`).
 * - **Unambiguous names** (`access_token`, `password`, `token`, `jwt`, `x-amz-*`, …) outside
 *   a path-like token redact behind a real query separator (`?`, `&`, `#`) on a token that
 *   starts like a host or an identifier — `redirect_uri=/cb?access_token=SECRET`,
 *   `cfg?jwt=SECRET`, `host:8080?apikey=…`, `x=1&%74oken=…` — but never behind `;`
 *   (`let a;token=next()`, `a;password=input()`) and never on a token opening with code
 *   punctuation (`if (x?token=1 : 2)`).
 *
 * Linear: the text is cut on whitespace once and each token is visited once; a token without
 * `=` — or, when the text has no `/`, one the pre-scan finds no unambiguous name (or percent
 * escape) in — is skipped without the query regex, and the query pattern inside a token cannot
 * cross the whitespace boundary.
 */
function redactSensitiveQueryParams(text: string): string {
  if (!text.includes('=')) return text
  const hasSlash = text.includes('/')
  if (!hasSlash && !UNIQUE_QUERY_NAME_SCAN.test(text)) return text
  return text
    .split(TEXT_TOKEN_SEPARATOR)
    .map((token) => {
      if (token.length === 0 || !token.includes('=')) return token
      const pathLike = isPathLikeToken(token)
      // A non-path token can only carry an unambiguous name: skip the query regex otherwise.
      if (!pathLike && !UNIQUE_QUERY_NAME_SCAN.test(token)) return token
      // A non-path token must start like a host or an identifier to be a query at all.
      const queryShaped = IDENTIFIER_START.test(token)
      return token.replace(
        SENSITIVE_QUERY_PARAM,
        (match: string, separator: string, name: string, value: string) => (
          replaceSensitiveQueryParam(pathLike, queryShaped, match, separator, name, value)
        ),
      )
    })
    .join('')
}

/**
 * Replace URL credentials' userinfo with `[redacted]` and the sensitive query values of every
 * URL token too.
 */
export function redactUrlCredentials(text: string): string {
  if (text.length === 0) return text
  // No `@`, no userinfo: skip both userinfo scans entirely (a fast path for URL-free text).
  let out = text
  if (out.includes('@')) {
    out = out
      .replace(new RegExp(URL_USERINFO_SOURCE, 'gi'), '$1[redacted]@')
      .replace(new RegExp(URL_USERINFO_LOOSE_SOURCE, 'gi'), '$1[redacted]@')
  }
  return redactSensitiveQueryParams(out)
}

/**
 * Token shapes worth redacting on sight: the hyphenated families (`sk-…`, `pk-…`,
 * `xoxb-…`) and the underscore-prefixed GitHub ones (`ghp_…`, `gho_…`, `ghu_…`, `ghs_…`,
 * `ghr_…`, `github_pat_…`). Classic GitHub tokens use an underscore, which the old
 * hyphen-only pattern never matched.
 */
const TOKEN_SHAPE = /\b(?:(?:sk|pk|xox[baprs])-|(?:ghp|gho|ghu|ghs|ghr)_|github_pat_)[A-Za-z0-9_-]{8,}\b/g

/**
 * An `Authorization: Bearer …` header, plain or JSON-quoted. The token stops at
 * whitespace or a quote so `"Authorization": "Bearer tok"` keeps its closing quote
 * instead of swallowing it into the redaction.
 */
const BEARER_HEADER = /(["']?\bAuthorization["']?\s*[:=]\s*["']?Bearer\s+)[^\s"']+/gi

/** Redact configured credential values and common token shapes (sk-…, Bearer …, URL userinfo). */
export function redactSecrets(text: string, secrets: readonly string[]): string {
  let out = text
  for (const secret of secrets) {
    if (secret.length === 0 || out.includes(secret)) out = out.split(secret).join('[redacted]')
  }
  // Every token shape carries a `-` or `_` prefix marker; the Bearer header spells
  // `Authorization`. Skipping the scans when neither is present keeps per-chunk streaming
  // redaction cheap on ordinary text (v0.6.5 N15).
  if (out.includes('-') || out.includes('_')) out = out.replace(TOKEN_SHAPE, '[redacted]')
  if (/authoriz/i.test(out)) out = out.replace(BEARER_HEADER, '$1[redacted]')
  out = redactUrlCredentials(out)
  return out
}

// ---- streaming redaction ----------------------------------------------------------------------- //

/**
 * The literal token families {@link TOKEN_SHAPE} recognises. Kept in one list so the streaming
 * redactor can hold a trailing run that could still grow into one of them.
 */
const TOKEN_SHAPE_PREFIXES: readonly string[] = [
  'sk-', 'pk-', 'xoxa-', 'xoxb-', 'xoxp-', 'xoxr-', 'xoxs-',
  'ghp_', 'gho_', 'ghu_', 'ghs_', 'ghr_', 'github_pat_',
]

const AUTHORIZATION_WORD = 'authorization'
const BEARER_WORD = 'bearer'
const SPACE_CHAR = /\s/

/** ASCII whitespace test by code unit (Unicode whitespace falls back to {@link SPACE_CHAR}). */
function isSpaceCode(code: number): boolean {
  return code === 32 || (code >= 9 && code <= 13)
}

function isSpaceAtIndex(text: string, index: number): boolean {
  const code = text.charCodeAt(index)
  return code < 128 ? isSpaceCode(code) : SPACE_CHAR.test(text[index] ?? '')
}

/** `[A-Za-z0-9_-]` by code unit. */
function isTokenBodyCode(code: number): boolean {
  return (code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122)
    || code === 95 || code === 45
}

/** `[A-Za-z0-9_]` by code unit. */
function isWordCode(code: number): boolean {
  return (code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 95
}

/**
 * A redactor for text that arrives in arbitrary chunks (`dst exec --include-deltas`).
 *
 * {@link redactSecrets} needs complete matches: a credential split across two chunks
 * (`TESTSECRET` then `0123456789`, or `sk-` then the rest, or `Bearer ` then the token) is
 * invisible to a per-chunk pass, so every chunk leaks the piece it carries. This redactor
 * holds back the smallest tail that could still grow into a match — an in-progress env
 * secret, token shape, `Authorization: Bearer` header or URL/query token — and emits the safe
 * prefix redacted. Concatenating everything {@link push} returns and the final {@link flush}
 * yields the same redacted text {@link redactSecrets} would produce on the whole string for
 * every possible split point.
 */
export interface StreamingSecretRedactor {
  /** Feed the next chunk; returns the redacted safe prefix (possibly empty). */
  push(chunk: string): string
  /** Emit everything still held back, redacted (empty when nothing is pending). */
  flush(): string
}

/** True when `text` ends with a non-empty prefix (proper or whole) of one of `secrets`. */
function literalHoldStart(text: string, secrets: readonly string[]): number {
  let longest = 0
  for (const secret of secrets) if (secret.length > longest) longest = secret.length
  if (longest === 0) return text.length
  const end = text.length
  const first = Math.max(0, end - longest)
  for (let index = first; index < end; index += 1) {
    const length = end - index
    for (const secret of secrets) {
      if (length > secret.length || length === 0) continue
      if (text.charCodeAt(index) !== secret.charCodeAt(0)) continue
      let matches = true
      for (let offset = 1; offset < length; offset += 1) {
        if (text.charCodeAt(index + offset) !== secret.charCodeAt(offset)) { matches = false; break }
      }
      if (matches) return index
    }
  }
  return end
}

/** Earliest position in the trailing `[A-Za-z0-9_-]` run that could still become a token. */
function tokenHoldStart(text: string): number {
  const end = text.length
  let runStart = end
  while (runStart > 0 && isTokenBodyCode(text.charCodeAt(runStart - 1))) runStart -= 1
  if (runStart >= end) return end
  // Candidate starts are the run start and every index right after a `-`.
  let index = runStart
  for (;;) {
    const remaining = end - index
    for (const prefix of TOKEN_SHAPE_PREFIXES) {
      // `tail.startsWith(prefix)` and `prefix.startsWith(tail)`, without slicing the whole
      // remaining run for every index: the prefix check is bounded by the prefix lengths.
      if (remaining >= prefix.length) {
        if (text.startsWith(prefix, index)) return index
      } else if (prefix.startsWith(text.slice(index))) {
        return index
      }
    }
    const dash = text.indexOf('-', index + 1)
    if (dash < 0 || dash + 1 >= end) return end
    index = dash + 1
  }
}

/** Whether an `Authorization … Bearer …` header starting at `start` is still unfinished. */
function bearerIncomplete(text: string, start: number): boolean {
  let index = start
  if (text[index] === '"' || text[index] === "'") index += 1
  // The `\b` before `Authorization` needs a non-word character (or text start) in front.
  if (index > 0 && isWordCode(text.charCodeAt(index - 1))) return false
  const literalLength = Math.min(text.length - index, AUTHORIZATION_WORD.length)
  if (literalLength === 0) return true
  const literal = text.slice(index, index + literalLength).toLowerCase()
  if (!AUTHORIZATION_WORD.startsWith(literal)) return false
  if (literalLength < AUTHORIZATION_WORD.length) return true
  index += AUTHORIZATION_WORD.length
  if (text[index] === '"' || text[index] === "'") index += 1
  while (index < text.length && isSpaceAtIndex(text, index)) index += 1
  if (index >= text.length) return true
  if (text[index] !== ':' && text[index] !== '=') return false
  index += 1
  while (index < text.length && isSpaceAtIndex(text, index)) index += 1
  if (index >= text.length) return true
  if (text[index] === '"' || text[index] === "'") index += 1
  const wordLength = Math.min(text.length - index, BEARER_WORD.length)
  if (wordLength === 0) return true
  const word = text.slice(index, index + wordLength).toLowerCase()
  if (!BEARER_WORD.startsWith(word)) return false
  if (wordLength < BEARER_WORD.length) return true
  index += BEARER_WORD.length
  let spaces = 0
  while (index < text.length && isSpaceAtIndex(text, index)) { index += 1; spaces += 1 }
  if (spaces === 0) return index >= text.length
  if (index >= text.length) return true
  if (text[index] === '"' || text[index] === "'") return false
  // The token run `[^\s"']+` must have at least one character before its delimiter.
  if (index >= text.length) return true
  while (index < text.length) {
    const code = text.charCodeAt(index)
    if (code === 34 || code === 39 || isSpaceAtIndex(text, index)) break
    index += 1
  }
  return index >= text.length
}

/** Earliest position of an unfinished `Authorization: Bearer …` header. */
function bearerHoldStart(text: string): number {
  const end = text.length
  for (let index = 0; index < end; index += 1) {
    const code = text.charCodeAt(index)
    if (code !== 34 && code !== 39 && code !== 97 && code !== 65) continue
    if (bearerIncomplete(text, index)) return index
  }
  return end
}

/**
 * Start of the trailing token that could still become a URL credential or a sensitive query
 * parameter. A URL's userinfo (and its `@`, `://` or query `=`) lives inside one
 * whitespace-delimited token — and a tab stays inside it once a `://` appeared on the line,
 * because WHATWG `new URL` strips tabs from a password (`https://u:SE\tCRET@host`).
 */
function urlHoldStart(text: string): number {
  const end = text.length
  let regionStart = end
  while (regionStart > 0) {
    const code = text.charCodeAt(regionStart - 1)
    if (code === 32 || code === 10 || code === 13 || code === 12 || code === 11) break
    regionStart -= 1
  }
  if (text.slice(regionStart).includes('://')) return regionStart
  let start = end
  while (start > 0 && !isSpaceAtIndex(text, start - 1)) start -= 1
  return start
}

/**
 * Pull `cut` back so it never falls strictly inside a complete credential occurrence: a match
 * that straddled the chunk boundary would be invisible to the redaction of either half.
 * Repeats until nothing more overlaps (lowering the cut can expose an earlier overlapping
 * match, e.g. a secret containing a token shape).
 */
const SPLIT_TOKEN_SHAPE = new RegExp(TOKEN_SHAPE.source, 'g')
const SPLIT_BEARER_HEADER = new RegExp(BEARER_HEADER.source, 'gi')
const SPLIT_URL_USERINFO = new RegExp(URL_USERINFO_SOURCE, 'gi')
const SPLIT_URL_USERINFO_LOOSE = new RegExp(URL_USERINFO_LOOSE_SOURCE, 'gi')
const SPLIT_SENSITIVE_QUERY = new RegExp(SENSITIVE_QUERY_PARAM.source, 'gi')

function avoidMatchSplits(text: string, cut: number, secrets: readonly string[]): number {
  let bound = cut
  for (;;) {
    let lowered = bound
    for (const secret of secrets) {
      const length = secret.length
      if (length === 0 || lowered === 0) continue
      const from = Math.max(0, lowered - length + 1)
      let search = from
      while (search < lowered) {
        const at = text.indexOf(secret, search)
        if (at < 0 || at >= lowered) break
        if (at + length > lowered) lowered = at
        search = at + 1
      }
    }
    for (const pattern of [SPLIT_TOKEN_SHAPE, SPLIT_BEARER_HEADER, SPLIT_URL_USERINFO, SPLIT_URL_USERINFO_LOOSE, SPLIT_SENSITIVE_QUERY]) {
      if (lowered === 0) break
      pattern.lastIndex = 0
      let match: RegExpExecArray | null
      while ((match = pattern.exec(text)) !== null) {
        if (match.index >= lowered) break
        if (match.index < lowered && match.index + match[0].length > lowered) lowered = match.index
        if (match[0].length === 0) pattern.lastIndex += 1
      }
      pattern.lastIndex = 0
    }
    if (lowered === bound) return bound
    bound = lowered
  }
}

/**
 * Pull `cut` back so it never falls inside a complete configured secret occurrence
 * (v0.6.6 G04).
 *
 * The bounded lookback fast path emits ordinary whitespace-free text 64 characters at a
 * time; a configured secret sitting right across that cut would be split so neither half
 * matched `redactSecrets`. Unlike {@link avoidMatchSplits}, this only inspects the bounded
 * window a straddling match can start in (`[cut - length + 1, cut)`), so the work per push
 * stays `O(numSecrets * longestSecret)` — independent of the buffer length — and a 16k
 * single-character stream remains linear. Loops while `bound` lowers in case lowering the
 * cut exposes an earlier overlapping secret.
 */
function avoidLiteralSplits(text: string, cut: number, secrets: readonly string[]): number {
  let bound = cut
  for (;;) {
    let lowered = bound
    for (const secret of secrets) {
      const length = secret.length
      if (length === 0 || lowered === 0) continue
      const from = Math.max(0, lowered - length + 1)
      for (let at = from; at < lowered; at += 1) {
        if (at + length > lowered && text.startsWith(secret, at)) {
          lowered = at
          break
        }
      }
    }
    if (lowered === bound) return bound
    bound = lowered
  }
}

/**
 * Longest ambiguous credential token the streaming redactor buffers before it redacts the
 * token and suppresses the rest of it (v0.6.5 N15): an unresolved `sk-…`, `Bearer …` or URL
 * credential stream never grows the buffer — or the work per push — without bound.
 */
export const MAX_STREAM_AMBIGUOUS_BYTES = 8192
/** Smallest lookback tail kept while no credential, token shape, Bearer header or URL is in progress. */
const STREAM_LOOKBACK_FLOOR = 64
/** Pending length above which a held candidate switches to coarse `O(chunk)` accumulation. */
const STREAM_COARSE_WINDOW = 256
const ALNUM_START = /^[A-Za-z0-9]/
const STREAM_DELIMITER = /[\s"']/
/** The delimiter that ends a suppressed unresolved candidate: whitespace (v0.6.5 review). */
const STREAM_WHITESPACE = /\s/
/**
 * The delimiter that ends a suppressed URL candidate (v0.6.6 G05): the same non-tab
 * whitespace class {@link urlHoldStart} keeps a URL inside, because WHATWG `new URL`
 * strips tabs from a password (`https://u:…\tPRIVATE@host`) — stopping suppression at a
 * tab would release the rest of the credential verbatim.
 */
const STREAM_URL_DELIMITER = /[ \n\r\f\v]/

function longestSecret(secrets: readonly string[]): number {
  let longest = 0
  for (const secret of secrets) if (secret.length > longest) longest = secret.length
  return longest
}

/** Whether a whitespace-delimited token could still grow into a credential, URL or query. */
function tokenCouldBecomeMatch(token: string): boolean {
  const length = token.length
  if (length === 0) return false
  for (let index = 0; index < length; index += 1) {
    const code = token.charCodeAt(index)
    // `: @ ? & = # ; % / \` — every character a URL credential, query or path prefix needs.
    if (code === 58 || code === 64 || code === 63 || code === 38 || code === 61 || code === 35
      || code === 59 || code === 37 || code === 47 || code === 92) return true
  }
  if (token.charCodeAt(0) === 46 || token.charCodeAt(0) === 91) return true // `.`/`[` path or link prefixes
  // A scheme-less `www.` host is a path-like prefix (`www.h.com/cb?code=…`, see
  // {@link PATH_PREFIX}): its query names are redacted only while that prefix is intact, so
  // the token cannot be cut down to a lookback tail mid-host (v0.6.5 review).
  if (length >= 4 && /^www\./i.test(token)) return true
  let index = 0
  for (;;) {
    for (const prefix of TOKEN_SHAPE_PREFIXES) {
      if (token.startsWith(prefix, index)) return true
    }
    const dash = token.indexOf('-', index + 1)
    if (dash < 0 || dash + 1 >= length) return false
    index = dash + 1
  }
}

/**
 * The context a pending buffer needs when a long token was split across emitted chunks: the
 * character that precedes `pending` in the real stream (for `\b`/lookbehind boundaries) and
 * whether the token started alphanumeric (for the query-shaped/identifier rules).
 */
interface StreamContinuation {
  prevChar: string
  tokenStartsAlnum: boolean
}

/** The first character of the token that ends just before `cut` inside `text`. */
function tokenStartCharBefore(text: string, cut: number): string {
  let index = cut
  while (index > 0 && !SPACE_CHAR.test(text[index - 1] ?? '')) index -= 1
  return text[index] ?? ''
}

/**
 * Redact one emitted piece of the stream, simulating the continuation context of a token
 * whose start was already emitted with a tiny synthetic prefix (stripped from the output).
 */
function redactStreamPiece(text: string, secrets: readonly string[], cont: StreamContinuation | undefined): string {
  if (text.length === 0) return ''
  if (cont === undefined) return redactSecrets(text, secrets)
  let synth = ''
  if (/[A-Za-z0-9]/.test(cont.prevChar) !== cont.tokenStartsAlnum) {
    synth = cont.tokenStartsAlnum ? 'a' : '('
  }
  const withPrev = `${synth}${cont.prevChar}`
  const out = redactSecrets(`${withPrev}${text}`, secrets)
  if (out.startsWith(withPrev)) return out.slice(withPrev.length)
  const prevOnly = redactSecrets(`${cont.prevChar}${text}`, secrets)
  if (prevOnly.startsWith(cont.prevChar)) return prevOnly.slice(cont.prevChar.length)
  return redactSecrets(text, secrets)
}

export function createStreamingSecretRedactor(secrets: () => readonly string[]): StreamingSecretRedactor {
  let pending = ''
  let cont: StreamContinuation | undefined
  let activeHold = false
  let suppress = false
  /** What ends the current suppression: whitespace, or quotes too for a quoted Bearer header. */
  let suppressDelimiter = STREAM_WHITESPACE

  /**
   * Redact an over-long unresolved candidate: emit one `[redacted]` for the whole ambiguous
   * region and suppress the rest of the token until its delimiter (v0.6.5 N15 review).
   *
   * The marker is unconditional: `redactSecrets(pending)` can leave the unresolved tail
   * verbatim when an earlier substring matched (`https://user:sk-1234567890.MY_REAL_PASS_…`
   * redacts only `sk-…`), which would emit the rest of the candidate unredacted. And
   * suppression ends at whitespace, never at a quote: a `"` inside a URL userinfo
   * (`https://user:…"SECRET@host`) is part of the authority, not a boundary. Only a quoted
   * `Authorization: Bearer …` header may stop at its closing quote, matching the header
   * pattern's own `[^\s"']+` token class.
   */
  const overflowAmbiguous = (out: string): string => {
    // The delimiter that ends suppression must match the ambiguity that overflowed
    // (v0.6.6 G05): a quoted `Authorization: Bearer …` header may stop at its closing quote
    // (the header pattern's own `[^\s"']+` class); a URL keeps tabs inside its userinfo
    // (WHATWG `new URL` strips them from a password), so only non-tab whitespace ends it;
    // anything else ends at ordinary whitespace.
    suppressDelimiter = /^["']?authorization/i.test(pending)
      ? STREAM_DELIMITER
      : pending.includes('://') ? STREAM_URL_DELIMITER : STREAM_WHITESPACE
    out += '[redacted]'
    pending = ''
    cont = undefined
    activeHold = false
    suppress = true
    return out
  }

  return {
    push(chunk: string): string {
      if (chunk.length === 0) return ''
      pending += chunk
      let out = ''
      if (activeHold) {
        // Coarse accumulation while an active candidate is unfinished: the only character
        // that can end or resolve it is a delimiter, and the only other exit is the cap.
        if (!STREAM_DELIMITER.test(chunk)) {
          if (pending.length > MAX_STREAM_AMBIGUOUS_BYTES) return overflowAmbiguous(out)
          return out
        }
        activeHold = false
      }
      for (;;) {
        if (suppress) {
          const delimiter = suppressDelimiter.exec(pending)
          if (delimiter === null) {
            pending = ''
            return out
          }
          pending = pending.slice(delimiter.index)
          suppress = false
          suppressDelimiter = STREAM_WHITESPACE
          activeHold = false
          cont = undefined
          continue
        }
        if (pending.length === 0) return out
        const current = secrets()
        const lookback = Math.max(STREAM_LOOKBACK_FLOOR, longestSecret(current))
        const literal = literalHoldStart(pending, current)
        const tokenHold = tokenHoldStart(pending)
        const bearer = bearerHoldStart(pending)
        const rawUrl = urlHoldStart(pending)
        let urlHold = rawUrl
        let boundedUrl = false
        const token = pending.slice(rawUrl)
        if (token.length > lookback && !tokenCouldBecomeMatch(token)) {
          // Ordinary whitespace-free text: keep only the small lookback tail so the buffer
          // and the work per push stay bounded (v0.6.5 N15).
          urlHold = pending.length - lookback
          boundedUrl = true
        }
        let cut = Math.min(literal, tokenHold, bearer, urlHold)
        // The bounded lookback is only the binding hold when no literal, token-shape or
        // Bearer hold pulls the cut earlier (v0.6.6 G04). On that fast path the whole-buffer
        // `avoidMatchSplits` scan is skipped in favour of the bounded literal window check,
        // so a configured secret sitting across the 64-character cut is never split while
        // the per-push cost stays independent of the buffer length.
        const boundedInactive = boundedUrl && cut === urlHold && urlHold === pending.length - lookback
        if (cut > 0) cut = boundedInactive
          ? avoidLiteralSplits(pending, cut, current)
          : avoidMatchSplits(pending, cut, current)
        if (cut <= 0) {
          if (pending.length > STREAM_COARSE_WINDOW) {
            if (pending.length > MAX_STREAM_AMBIGUOUS_BYTES) return overflowAmbiguous(out)
            activeHold = true
          }
          return out
        }
        const piece = pending.slice(0, cut)
        const remainder = pending.slice(cut)
        out += redactStreamPiece(piece, current, cont)
        if (remainder.length === 0) {
          pending = ''
          cont = undefined
          continue
        }
        const charBefore = pending[cut - 1] ?? ''
        if (!SPACE_CHAR.test(charBefore) && !SPACE_CHAR.test(remainder[0] ?? '')) {
          cont = {
            prevChar: charBefore,
            tokenStartsAlnum: cont !== undefined
              ? cont.tokenStartsAlnum
              : ALNUM_START.test(tokenStartCharBefore(pending, cut)),
          }
        } else {
          cont = undefined
        }
        pending = remainder
      }
    },
    flush(): string {
      const current = secrets()
      const out = pending.length === 0 || suppress ? '' : redactStreamPiece(pending, current, cont)
      pending = ''
      cont = undefined
      suppress = false
      suppressDelimiter = STREAM_WHITESPACE
      activeHold = false
      return out
    },
  }
}
