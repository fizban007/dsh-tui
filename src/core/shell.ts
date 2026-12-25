/**
 * Local `!<command>` shell passthrough: run a command in the session's working directory
 * and capture its combined output without involving the LLM or the DSH session.
 *
 * The runner is deliberately defensive. Output is bounded at `LOCAL_SHELL_MAX_BYTES`
 * (a runaway `yes` or `cat big.log` cannot eat memory), cancellation kills the whole
 * process group (a `sleep 30` started through a shell leaves no orphan behind), and no
 * failure — a missing working directory, a shell that will not spawn — ever rejects: the
 * caller always gets a result it can render.
 */
import { spawn } from 'node:child_process'

/** Hard cap on the bytes kept from one command's combined stdout+stderr (64 KiB). */
export const LOCAL_SHELL_MAX_BYTES = 64 * 1024
/** How many trailing output lines the transcript keeps for one command. */
export const LOCAL_SHELL_TAIL_LINES = 200
/** How long a cancelled command gets between SIGTERM and SIGKILL. */
const KILL_ESCALATION_MS = 1500
/** Minimum gap between live `onChunk` updates while output streams. */
const CHUNK_THROTTLE_MS = 50

export interface LocalShellResult {
  /** Combined stdout+stderr, bounded by `maxBytes`. */
  output: string
  exitCode: number | null
  signal: string | null
  cancelled: boolean
  truncated: boolean
  durationMs: number
  /** Spawn failure (e.g. a working directory that does not exist); never a command failure. */
  error?: string
}

export interface LocalShellOptions {
  cwd: string
  signal?: AbortSignal
  env?: NodeJS.ProcessEnv
  /** Byte cap for the captured output; defaults to {@link LOCAL_SHELL_MAX_BYTES}. */
  maxBytes?: number
  /** Live output while the command runs: the output so far and whether it was cut at the cap. */
  onChunk?: (output: string, truncated: boolean) => void
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Drop a trailing incomplete UTF-8 sequence from bytes cut at the cap, so truncation
 * never shows a replacement character that was not in the command's output.
 */
function trimIncompleteUtf8Tail(bytes: Buffer): Buffer {
  let index = bytes.length - 1
  let continuations = 0
  while (index >= 0 && continuations < 3 && ((bytes[index] ?? 0) & 0xc0) === 0x80) {
    index -= 1
    continuations += 1
  }
  if (index < 0) return bytes
  const lead = bytes[index] ?? 0
  const needed = (lead & 0x80) === 0 ? 1 : (lead & 0xe0) === 0xc0 ? 2 : (lead & 0xf0) === 0xe0 ? 3 : (lead & 0xf8) === 0xf0 ? 4 : 1
  return bytes.length - index >= needed ? bytes : bytes.subarray(0, index)
}

/**
 * Run `command` through the user's shell (`$SHELL -c`) in `opts.cwd`, capturing stdout and
 * stderr into one bounded buffer. Resolves — never rejects — once the command (or its
 * kill after an abort) has fully exited and its streams have drained.
 */
export function runLocalShell(
  command: string,
  opts: LocalShellOptions,
): Promise<LocalShellResult> {
  const startedAt = Date.now()
  const maxBytes = typeof opts.maxBytes === 'number' && Number.isFinite(opts.maxBytes) && opts.maxBytes > 0
    ? Math.floor(opts.maxBytes)
    : LOCAL_SHELL_MAX_BYTES
  const signal = opts.signal
  const result = (partial: Partial<LocalShellResult> = {}): LocalShellResult => ({
    output: '',
    exitCode: null,
    signal: null,
    cancelled: false,
    truncated: false,
    durationMs: Math.max(0, Date.now() - startedAt),
    ...partial,
  })
  // An already-cancelled request never spawns anything.
  if (signal?.aborted === true) return Promise.resolve(result({ cancelled: true }))

  return new Promise<LocalShellResult>((resolve) => {
    const chunks: Buffer[] = []
    let size = 0
    let truncated = false
    let cancelled = false
    let settled = false
    let lastEmitAt = 0
    let emitTimer: NodeJS.Timeout | undefined
    let killTimer: NodeJS.Timeout | undefined

    const decode = (): string => {
      if (size === 0) return ''
      const bytes = Buffer.concat(chunks, size)
      return (truncated ? trimIncompleteUtf8Tail(bytes) : bytes).toString('utf8')
    }

    const emit = (): void => {
      if (opts.onChunk === undefined) return
      lastEmitAt = Date.now()
      try {
        opts.onChunk(decode(), truncated)
      } catch {
        /* a broken observer never fails the command */
      }
    }

    const scheduleEmit = (): void => {
      if (opts.onChunk === undefined || emitTimer !== undefined) return
      const wait = Math.max(0, CHUNK_THROTTLE_MS - (Date.now() - lastEmitAt))
      emitTimer = setTimeout(() => {
        emitTimer = undefined
        if (!settled) emit()
      }, wait)
      // A pending UI update must never hold the process open on its own.
      emitTimer.unref?.()
    }

    const onData = (chunk: Buffer): void => {
      if (truncated) return
      const room = maxBytes - size
      if (room <= 0) {
        truncated = true
        scheduleEmit()
        return
      }
      if (chunk.length <= room) {
        chunks.push(chunk)
        size += chunk.length
      } else {
        // Keep what fits and drop the rest: the command keeps running, we just stop storing.
        chunks.push(chunk.subarray(0, room))
        size += room
        truncated = true
      }
      if (Date.now() - lastEmitAt >= CHUNK_THROTTLE_MS) {
        if (emitTimer !== undefined) {
          clearTimeout(emitTimer)
          emitTimer = undefined
        }
        emit()
      } else {
        scheduleEmit()
      }
    }

    const cleanup = (): void => {
      if (emitTimer !== undefined) {
        clearTimeout(emitTimer)
        emitTimer = undefined
      }
      if (killTimer !== undefined) {
        clearTimeout(killTimer)
        killTimer = undefined
      }
      signal?.removeEventListener('abort', onAbort)
    }

    const finish = (outcome: LocalShellResult): void => {
      if (settled) return
      settled = true
      cleanup()
      if (opts.onChunk !== undefined) {
        try {
          opts.onChunk(outcome.output, outcome.truncated)
        } catch {
          /* a broken observer never fails the command */
        }
      }
      resolve(outcome)
    }

    const shell = process.env.SHELL || '/bin/sh'
    let child: ReturnType<typeof spawn>
    try {
      child = spawn(shell, ['-c', command], {
        cwd: opts.cwd,
        env: opts.env ?? process.env,
        stdio: ['ignore', 'pipe', 'pipe'],
        // Its own process group on POSIX, so an abort can kill the shell and everything it
        // started (`-pid`) instead of orphaning a `sleep` in the background.
        detached: process.platform !== 'win32',
      })
    } catch (error) {
      resolve(result({ error: messageOf(error) }))
      return
    }

    const killGroup = (sig: NodeJS.Signals): void => {
      const pid = child.pid
      if (pid !== undefined && process.platform !== 'win32') {
        try {
          process.kill(-pid, sig)
          return
        } catch {
          /* the group is already gone: fall back to the child itself */
        }
      }
      try {
        child.kill(sig)
      } catch {
        /* already dead */
      }
    }

    /**
     * Stop listening for output and let go of the child's pipes. An escaped grandchild
     * (`setsid sleep 30`, or a backgrounded job that inherited the pipes) can hold
     * stdout/stderr open long after the direct child is dead, which would keep `'close'`
     * from ever firing; destroying the streams and unreffing the child lets a cancelled
     * run settle at once instead of hanging the card, Esc, Ctrl+C or `/quit`.
     */
    const releaseStreams = (): void => {
      try {
        child.stdout?.destroy()
      } catch {
        /* destroying a closed pipe is harmless */
      }
      try {
        child.stderr?.destroy()
      } catch {
        /* destroying a closed pipe is harmless */
      }
      try {
        child.unref?.()
      } catch {
        /* unreffing a dead child is harmless */
      }
    }

    const onAbort = (): void => {
      if (settled || cancelled) return
      cancelled = true
      killGroup('SIGTERM')
      // A command that traps or ignores SIGTERM is killed outright after the grace period;
      // if something escaped the process group and still holds the pipes, settle here too.
      killTimer = setTimeout(() => {
        killTimer = undefined
        if (settled) return
        killGroup('SIGKILL')
        releaseStreams()
        finish(result({ output: decode(), truncated, cancelled: true }))
      }, KILL_ESCALATION_MS)
      killTimer.unref?.()
    }

    child.stdout?.on('data', onData)
    child.stderr?.on('data', onData)
    child.once('error', (error) => {
      finish(result({ output: decode(), truncated, cancelled, error: messageOf(error) }))
    })
    // Once cancelled, the child's exit is enough to settle: whatever it left behind in a
    // new session may still hold the pipes open, so `'close'` cannot be waited for.
    child.once('exit', (code, sig) => {
      if (settled || !cancelled) return
      releaseStreams()
      finish(result({
        output: decode(),
        exitCode: code ?? null,
        signal: sig ?? null,
        cancelled: true,
        truncated,
      }))
    })
    child.once('close', (code, sig) => {
      finish(result({
        output: decode(),
        exitCode: code ?? null,
        signal: sig ?? null,
        cancelled,
        truncated,
      }))
    })
    signal?.addEventListener('abort', onAbort, { once: true })
    // The signal may have aborted between the early return above and this listener.
    if (signal?.aborted === true) onAbort()
  })
}
