import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { LOCAL_SHELL_MAX_BYTES, LOCAL_SHELL_TAIL_LINES, runLocalShell } from '../src/core/shell.js'

const temps: string[] = []

/** Whether the host has a `setsid` binary (util-linux); the escape tests skip without it. */
function setsidAvailable(): boolean {
  return spawnSync('sh', ['-c', 'command -v setsid'], { stdio: 'ignore' }).status === 0
}

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-tui-shell-'))
  temps.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('local shell passthrough', () => {
  it('exposes the output caps the transcript relies on', () => {
    expect(LOCAL_SHELL_MAX_BYTES).toBe(64 * 1024)
    expect(LOCAL_SHELL_TAIL_LINES).toBe(200)
  })

  it('captures combined stdout and stderr and reports a zero exit', async () => {
    const result = await runLocalShell("printf 'out line\\n'; printf 'err line\\n' >&2", { cwd: tempDir() })
    expect(result.exitCode).toBe(0)
    expect(result.signal).toBeNull()
    expect(result.cancelled).toBe(false)
    expect(result.truncated).toBe(false)
    expect(result.error).toBeUndefined()
    expect(result.output).toContain('out line')
    expect(result.output).toContain('err line')
    expect(result.durationMs).toBeGreaterThanOrEqual(0)
  })

  it('reports a non-zero exit code without treating it as a spawn error', async () => {
    const result = await runLocalShell('exit 3', { cwd: tempDir() })
    expect(result.exitCode).toBe(3)
    expect(result.cancelled).toBe(false)
    expect(result.error).toBeUndefined()
  })

  it('runs in the requested working directory', async () => {
    const dir = tempDir()
    const result = await runLocalShell('pwd', { cwd: dir })
    expect(result.exitCode).toBe(0)
    expect(result.output.trim()).toBe(realpathSync(dir))
  })

  it('passes the given environment through to the command', async () => {
    const result = await runLocalShell("printf '%s' \"$DSH_LOCAL_SHELL_TEST\"", {
      cwd: tempDir(),
      env: { ...process.env, DSH_LOCAL_SHELL_TEST: 'ok-42' },
    })
    expect(result.output).toBe('ok-42')
  })

  it('caps the captured output at maxBytes without killing the command', async () => {
    const result = await runLocalShell("printf 'abcdefghijklmnop'", { cwd: tempDir(), maxBytes: 8 })
    expect(result.truncated).toBe(true)
    expect(result.output).toBe('abcdefgh')
    // Dropping bytes past the cap does not stop the command: it still ran to completion.
    const finished = await runLocalShell("printf 'abcdefghij'; exit 0", { cwd: tempDir(), maxBytes: 4 })
    expect(finished.exitCode).toBe(0)
    expect(finished.truncated).toBe(true)
    expect(finished.output).toBe('abcd')
  })

  it('never leaves a half UTF-8 character at the truncation boundary', async () => {
    // `é` is two bytes: cutting after the first byte yields no character, not U+FFFD.
    const result = await runLocalShell("printf 'é'", { cwd: tempDir(), maxBytes: 1 })
    expect(result.truncated).toBe(true)
    expect(result.output).toBe('')
    const exact = await runLocalShell("printf 'é'", { cwd: tempDir(), maxBytes: 2 })
    expect(exact.truncated).toBe(false)
    expect(exact.output).toBe('é')
  })

  it('streams live output through onChunk and ends on the final text', async () => {
    const calls: Array<{ output: string; truncated: boolean }> = []
    const result = await runLocalShell("printf first; sleep 0.15; printf second", {
      cwd: tempDir(),
      onChunk: (output, truncated) => { calls.push({ output, truncated }) },
    })
    expect(result.output).toBe('firstsecond')
    expect(calls.length).toBeGreaterThan(0)
    // A chunk arrived before the command finished, and the last call carries the whole text.
    expect(calls.some(call => call.output === 'first')).toBe(true)
    expect(calls.at(-1)).toEqual({ output: 'firstsecond', truncated: false })
  })

  it('reports the cap to onChunk once the output is truncated', async () => {
    const calls: Array<{ output: string; truncated: boolean }> = []
    const result = await runLocalShell("printf 'xxxxxxxxxxxx'", {
      cwd: tempDir(),
      maxBytes: 5,
      onChunk: (output, truncated) => { calls.push({ output, truncated }) },
    })
    expect(result.truncated).toBe(true)
    expect(calls.at(-1)).toEqual({ output: 'xxxxx', truncated: true })
  })

  it('cancels a running command through AbortSignal', async () => {
    const controller = new AbortController()
    const startedAt = Date.now()
    const pending = runLocalShell('sleep 30', { cwd: tempDir(), signal: controller.signal })
    setTimeout(() => { controller.abort() }, 60)
    const result = await pending
    expect(result.cancelled).toBe(true)
    // SIGTERM to the process group ends it promptly instead of waiting out the sleep.
    expect(Date.now() - startedAt).toBeLessThan(3000)
    expect(result.output).toBe('')
    expect(result.signal === 'SIGTERM' || result.exitCode !== null).toBe(true)
  })

  it('kills the whole process group, so a backgrounded child cannot outlive the cancel', async () => {
    const dir = tempDir()
    const marker = join(dir, 'late.txt')
    const controller = new AbortController()
    const pending = runLocalShell('sleep 1; printf late > "$DSH_SHELL_MARKER"', {
      cwd: dir,
      signal: controller.signal,
      env: { ...process.env, DSH_SHELL_MARKER: marker },
    })
    setTimeout(() => { controller.abort() }, 100)
    const result = await pending
    expect(result.cancelled).toBe(true)
    // Wait past the sleep the command had started: if the group survived, the file lands.
    await new Promise(resolve => { setTimeout(resolve, 1300) })
    expect(existsSync(marker)).toBe(false)
  })

  it('settles promptly when an escaped setsid grandchild still holds the pipes open', async () => {
    if (!setsidAvailable()) return
    const controller = new AbortController()
    const startedAt = Date.now()
    // The backgrounded `setsid sleep` inherits stdout/stderr and leaves the process group:
    // it is not killed by the abort and keeps the pipes open for its whole sleep, so
    // `'close'` cannot fire until it dies. The cancelled run must settle on the child's
    // exit instead of hanging for the grandchild's sleep.
    const pending = runLocalShell("sh -c '(setsid sleep 4 &) ; sleep 4'", { cwd: tempDir(), signal: controller.signal })
    setTimeout(() => { controller.abort() }, 100)
    const result = await pending
    expect(result.cancelled).toBe(true)
    expect(Date.now() - startedAt).toBeLessThan(2500)
  })

  it('settles on the SIGKILL escalation when the command escaped the process group', async () => {
    if (!setsidAvailable()) return
    const controller = new AbortController()
    const startedAt = Date.now()
    // `setsid` forks into a new session, so neither SIGTERM nor SIGKILL to the original
    // process group reaches the sleeper holding the pipes. The escalation timer is what
    // ends the wait: the run must settle cancelled instead of hanging.
    const pending = runLocalShell("sh -c 'setsid sleep 4'", { cwd: tempDir(), signal: controller.signal })
    setTimeout(() => { controller.abort() }, 100)
    const result = await pending
    expect(result.cancelled).toBe(true)
    expect(Date.now() - startedAt).toBeLessThan(3500)
  })

  it('never spawns anything when the signal is already aborted', async () => {
    const dir = tempDir()
    const marker = join(dir, 'ran.txt')
    const controller = new AbortController()
    controller.abort()
    const result = await runLocalShell('printf ran > "$DSH_SHELL_MARKER"', {
      cwd: dir,
      signal: controller.signal,
      env: { ...process.env, DSH_SHELL_MARKER: marker },
    })
    expect(result.cancelled).toBe(true)
    expect(result.output).toBe('')
    expect(result.exitCode).toBeNull()
    await new Promise(resolve => { setTimeout(resolve, 150) })
    expect(existsSync(marker)).toBe(false)
  })

  it('resolves with an error instead of rejecting when the working directory is missing', async () => {
    const missing = join(tempDir(), 'does', 'not', 'exist')
    const result = await runLocalShell('echo hi', { cwd: missing })
    expect(result.output).toBe('')
    expect(result.exitCode).toBeNull()
    expect(result.signal).toBeNull()
    expect(result.cancelled).toBe(false)
    expect(result.truncated).toBe(false)
    expect(typeof result.error).toBe('string')
    expect((result.error ?? '').length).toBeGreaterThan(0)
  })
})
