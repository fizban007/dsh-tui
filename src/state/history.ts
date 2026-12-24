import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

/** Private directory mode for the history folder (owner only). */
const DIR_MODE = 0o700
/** Private file mode for the history log: prompts are the user's own text. */
const FILE_MODE = 0o600

export function historyPath(targetName: string, env: NodeJS.ProcessEnv = process.env): string {
  const base = env.XDG_STATE_HOME ?? join(env.HOME ?? homedir(), '.local', 'state')
  const safe = targetName.replace(/[^A-Za-z0-9._-]/g, '_')
  return join(base, 'dsh-tui', `history-${safe}.jsonl`)
}

/**
 * Read a target's prompt history. History is a convenience, never a
 * requirement: a missing, unreadable or malformed file yields `[]` instead of
 * throwing, so a read-only or non-directory state path cannot stop the TUI.
 */
export function loadHistory(targetName: string, limit = 200, env: NodeJS.ProcessEnv = process.env): string[] {
  try {
    const file = historyPath(targetName, env)
    if (!existsSync(file)) return []
    const entries: string[] = []
    for (const line of readFileSync(file, 'utf8').split('\n')) {
      if (line.trim().length === 0) continue
      try {
        const value: unknown = JSON.parse(line)
        if (typeof value === 'string' && value.length > 0) entries.push(value)
      } catch { /* skip a torn or foreign line */ }
    }
    return entries.slice(-limit)
  } catch {
    return []
  }
}

export interface HistoryResult {
  ok: boolean
  error?: string
}

/**
 * Append one prompt to a target's history. Never throws: a failure (read-only
 * state dir, a file where the directory should be, a full disk) is reported back
 * so the caller can carry on and warn once — the TUI must not die before the
 * prompt is even sent. The directory is created 0700 and the file 0600 (a file
 * left 0644 by an older build is tightened in place).
 */
export function appendHistory(entry: string, targetName: string, env: NodeJS.ProcessEnv = process.env): HistoryResult {
  const text = entry.trim()
  if (text.length === 0) return { ok: true }
  try {
    const file = historyPath(targetName, env)
    const dir = dirname(file)
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: DIR_MODE })
    appendFileSync(file, JSON.stringify(text) + '\n', { encoding: 'utf8', mode: FILE_MODE })
    // `mode` only applies when a file is created, so tighten an existing one that
    // is readable by others; best effort — a chmod failure is not a write failure.
    try {
      if ((statSync(file).mode & 0o077) !== 0) chmodSync(file, FILE_MODE)
    } catch { /* best effort */ }
    return { ok: true }
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) }
  }
}
