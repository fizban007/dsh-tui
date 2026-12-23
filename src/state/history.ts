import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

export function historyPath(targetName: string, env: NodeJS.ProcessEnv = process.env): string {
  const base = env.XDG_STATE_HOME ?? join(env.HOME ?? homedir(), '.local', 'state')
  const safe = targetName.replace(/[^A-Za-z0-9._-]/g, '_')
  return join(base, 'dsh-tui', `history-${safe}.jsonl`)
}

export function loadHistory(targetName: string, limit = 200, env: NodeJS.ProcessEnv = process.env): string[] {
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
}

export function appendHistory(entry: string, targetName: string, env: NodeJS.ProcessEnv = process.env): void {
  const text = entry.trim()
  if (text.length === 0) return
  const file = historyPath(targetName, env)
  mkdirSync(dirname(file), { recursive: true })
  appendFileSync(file, JSON.stringify(text) + '\n', 'utf8')
}
