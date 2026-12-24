import { describe, expect, it } from 'vitest'
import { effectiveSecretValues, redactSecrets, redactUrlCredentials, secretValues, urlHasCredentials } from '../src/core/redact.js'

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
  it('redacts URL credentials in the text itself', () => {
    expect(redactSecrets('endpoint http://operator:pw123@host:8001/v1', [])).toBe('endpoint http://[redacted]@host:8001/v1')
    expect(redactUrlCredentials('https://token@example.test')).toBe('https://[redacted]@example.test')
    expect(urlHasCredentials('http://host:8001')).toBe(false)
    expect(urlHasCredentials('http://user:pass@host:8001')).toBe(true)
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
