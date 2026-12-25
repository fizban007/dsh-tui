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
 */
const URL_USERINFO_SOURCE = '([a-z][a-z0-9+.-]*:\\/\\/)([^\\s/?#]+)@'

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

/** Whether a value embeds URL credentials (`scheme://user[:pass]@host`). */
export function urlHasCredentials(value: string): boolean {
  return new RegExp(URL_USERINFO_SOURCE, 'i').test(value)
}

/** Replace URL credentials' userinfo with `[redacted]`. */
export function redactUrlCredentials(text: string): string {
  return text.replace(new RegExp(URL_USERINFO_SOURCE, 'gi'), '$1[redacted]@')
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
