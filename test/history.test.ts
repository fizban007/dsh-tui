import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { appendHistory, historyPath, loadHistory } from '../src/state/history.js'

describe('input history', () => {
  it('round-trips entries per target and skips blanks', () => {
    const home = mkdtempSync(join(tmpdir(), 'dsh-tui-history-'))
    const env = { HOME: home, XDG_STATE_HOME: join(home, 'state') } as NodeJS.ProcessEnv
    expect(loadHistory('flare', 200, env)).toEqual([])
    appendHistory('first prompt', 'flare', env)
    appendHistory('   ', 'flare', env)
    appendHistory('second prompt', 'freehand', env)
    expect(loadHistory('flare', 200, env)).toEqual(['first prompt'])
    expect(loadHistory('freehand', 200, env)).toEqual(['second prompt'])
    expect(historyPath('flare', env)).toContain('history-flare.jsonl')
  })
})
