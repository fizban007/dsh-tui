const SECRET_KEY = /(key|token|secret|password|passwd|auth|credential)/i
/** A value that is plainly a filesystem path, not a credential (an inherited `SSH_AUTH_SOCK`, say). */
const PATH_VALUE = /^(?:\/|~\/|\.{1,2}\/|[A-Za-z]:\\)/
/**
 * `scheme://userinfo@host` — the userinfo part can carry a password.
 *
 * The userinfo run stops only at whitespace or a path/query/fragment delimiter — never at
 * `@` — so a userinfo that itself contains an `@` (`ssh://user@foo:SECRET@evil.com/r.git`)
 * is matched whole up to the LAST `@` of the authority instead of leaking the password
 * after the first one.
 *
 * The lookbehind anchors the scheme at the start of a word (`git+ssh://` and `see:https://`
 * still match, an `xhttps://` inside a longer run does not): without it every offset inside
 * a long non-URL blob (`'a'.repeat(100_000)`) began a `[a-z0-9+.-]*` scan that ran to the
 * end of the string, which made redaction quadratic — seconds for one 100 KB line.
 *
 * The userinfo run excludes only an ASCII space (plus the authority delimiters): WHATWG
 * `new URL` silently strips tabs and newlines, and Unicode spaces (NBSP, U+2028, …) are
 * invisible in a terminal, so `https://u:SE\tCRET@host` still parses as a credentialed URL
 * and must be redacted like `https://u:SECRET@host`. Excluding the plain space keeps prose
 * like `https://host and user@example.com` from being spliced into one "userinfo".
 */
const URL_USERINFO_SOURCE = '(?<![a-z0-9+.-])([a-z][a-z0-9+.-]*:\\/\\/)([^ /?#]+)@'

/**
 * The same userinfo for the spellings WHATWG `new URL` accepts without a literal `//`:
 * `https:user:pass@host`, `https:/\user:pass@host`, `https:\\user:pass@host` (special
 * schemes treat `\` as `/`). Only an `http`/`https` base (with any npm `git+` prefixes) can
 * parse a userinfo this way, and the userinfo run is bounded at 512 characters so a
 * pathological string full of `http:` crumbs cannot go quadratic either.
 *
 * The inner scheme class deliberately omits `+`: a repeated `git+` prefix is `[a-z][a-z0-9.-]*\+`,
 * and allowing `+` inside that run as well gave every `+` in a token like `a+a+a+…@` two ways
 * to be consumed (inside the class, or as the prefix separator), which made a non-matching
 * token backtrack exponentially. Keeping `+` out leaves one way to split each prefix.
 */
const URL_USERINFO_LOOSE_SOURCE =
  '(?<![a-z0-9+.-])((?:[a-z][a-z0-9.-]*\\+)*https?:[\\\\/]*)([^ /?#]{1,512})@'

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
  'client_secret',
  'access_key',
  'api_key',
  'api-key',
  'apikey',
  'password',
  'secret',
  'token',
  'id_token',
  'auth',
  'code',
  'key',
  'sig',
]
const SENSITIVE_QUERY_SET = new Set(SENSITIVE_QUERY_NAMES)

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

/** Replace the value of every sensitive query/fragment parameter with `[redacted]`. */
function redactSensitiveQueryParams(text: string): string {
  if (!text.includes('=')) return text
  return text.replace(
    SENSITIVE_QUERY_PARAM,
    (match, separator: string, name: string, value: string) => {
      if (!SENSITIVE_QUERY_SET.has(queryParamName(name))) return match
      const trimmed = trimTrailingValuePunctuation(value)
      // A value made only of closing punctuation (`?token=)`) names no secret: leave it.
      if (trimmed.length === 0) return match
      return `${separator}${name}=[redacted]${value.slice(trimmed.length)}`
    },
  )
}

/** Replace URL credentials' userinfo with `[redacted]` and sensitive query values too. */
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
  for (const secret of secrets) out = out.split(secret).join('[redacted]')
  out = out.replace(TOKEN_SHAPE, '[redacted]')
  out = out.replace(BEARER_HEADER, '$1[redacted]')
  out = redactUrlCredentials(out)
  return out
}
