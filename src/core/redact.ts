const SECRET_KEY = /(key|token|secret|password|passwd|auth|credential)/i

/** Values from target env that look like credentials (redacted from diagnostics). */
export function secretValues(env: Record<string, string>): string[] {
  const found = new Set<string>()
  for (const [key, value] of Object.entries(env)) {
    if (SECRET_KEY.test(key) && value.length >= 4) found.add(value)
  }
  return [...found].sort((left, right) => right.length - left.length)
}

/** Redact configured credential values and common token shapes (sk-…, Bearer …). */
export function redactSecrets(text: string, secrets: readonly string[]): string {
  let out = text
  for (const secret of secrets) out = out.split(secret).join('[redacted]')
  out = out.replace(/\b(?:sk|pk|ghp|gho|ghu|ghs|xox[baprs])-[A-Za-z0-9_-]{8,}\b/g, '[redacted]')
  out = out.replace(/(\bAuthorization\s*[:=]\s*Bearer\s+)\S+/gi, '$1[redacted]')
  return out
}
