import { describe, expect, it } from 'vitest'
import { redactSecrets, secretValues } from '../src/core/redact.js'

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
})
