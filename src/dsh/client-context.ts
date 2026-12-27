/**
 * Best-effort interactive-client metadata for the `initialize` handshake.
 *
 * Kept free of React/Ink and of the connection module so the CLI can build it before the
 * TUI graph loads (and so a test/mock of `connection.ts` needs only its `connect` export).
 */
import { readlinkSync } from 'node:fs'
import type { TuiClientContext } from '../core/bridge-contract.js'

/**
 * Best-effort tty label for the interactive client context. Only a real terminal stdin
 * on POSIX yields the resolved `/dev/...` device; anything else omits the field, and no
 * path or platform can throw into startup.
 */
export function probeTuiTty(): string | undefined {
  try {
    if (process.platform === 'win32' || process.stdin.isTTY !== true) return undefined
    const target = readlinkSync('/proc/self/fd/0')
    return target.startsWith('/dev/') && target.length > '/dev/'.length ? target : undefined
  } catch {
    return undefined
  }
}

/** The interactive TUI's generic client context for the `initialize` handshake. */
export function tuiClientContext(profileName: string): TuiClientContext {
  const tty = probeTuiTty()
  return {
    pid: process.pid,
    profile: profileName,
    ...(tty === undefined ? {} : { tty }),
  }
}
