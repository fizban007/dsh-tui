import { describe, expect, it } from 'vitest'
import { replayEvents } from '../src/core/replay.js'
import { flareProfile } from '../src/profiles/flare/index.js'

function counter(): () => number {
  let id = 1
  return () => id++
}

describe('session replay', () => {
  it('rebuilds turns, reasoning, tools, diffs and title from persisted events', () => {
    const events = [
      { type: 'session/title', seq: 1, time: 1, data: { title: 'Fix footer' } },
      { type: 'session', version: 4, id: 's', cwd: '/work' },
      { type: 'turn/start', seq: 2, time: 1000, data: { turn: 1 } },
      { type: 'user/message', seq: 3, time: 1001, data: { content: [{ type: 'text', text: 'please fix it' }], source: { kind: 'user' } } },
      { type: 'user/message', seq: 31, time: 1002, data: { content: [{ type: 'text', text: '<system-reminder>ignored</system-reminder>' }], source: { kind: 'runtime-context' } } },
      { type: 'assistant/message', seq: 4, time: 2000, data: { message: { content: [{ type: 'reasoning', text: 'Check the footer\nDetails' }, { type: 'text', text: 'Looking now' }] } } },
      { type: 'tool/call', seq: 5, time: 2100, data: { callId: 'c1', name: 'edit', arguments: '{"file_path":"a.ts"}' } },
      { type: 'tool/result', seq: 6, time: 2200, data: { message: { toolCallId: 'c1', content: [{ type: 'text', text: 'Updated' }] }, meta: { diffs: [{ path: '/work/a.ts', oldText: 'a', newText: 'b' }] } } },
      { type: 'turn/end', seq: 7, time: 2500, data: { reason: { kind: 'completed' } } },
      { type: 'turn/start', seq: 8, time: 3000, data: { turn: 2 } },
      { type: 'user/message', seq: 9, time: 3001, data: { content: [{ type: 'text', text: 'stop' }] } },
      { type: 'turn/end', seq: 10, time: 3500, data: { reason: { kind: 'aborted' } } },
    ]
    const replayed = replayEvents(events, counter())
    expect(replayed.title).toBe('Fix footer')
    expect(replayed.turns).toBe(2)
    expect(replayed.hiddenTurns).toBe(0)
    expect(replayed.items.map(item => item.kind)).toEqual([
      'user', 'reasoning', 'assistant', 'tool-call', 'tool-result', 'turn-end', 'user', 'turn-end',
    ])
    expect(replayed.items[1]).toMatchObject({ kind: 'reasoning', title: 'Check the footer', body: 'Details', text: 'Check the footer\nDetails' })
    expect(replayed.items[2]).toMatchObject({ kind: 'assistant', text: 'Looking now' })
    expect(replayed.items[3]).toMatchObject({ kind: 'tool-call', callId: 'c1', name: 'edit', args: '{"file_path":"a.ts"}', startedAt: 2100 })
    expect(replayed.items[4]).toMatchObject({ kind: 'tool-result', name: 'edit', status: 'ok', output: 'Updated', durationMs: 100, diffs: [{ path: '/work/a.ts', oldText: 'a', newText: 'b' }] })
    expect(replayed.items[5]).toMatchObject({ kind: 'turn-end', outcome: 'completed', durationMs: 1500 })
    expect(replayed.items[7]).toMatchObject({ kind: 'turn-end', outcome: 'interrupted', durationMs: 500 })
  })

  it('replays profile-declared tool failures as failed tool results', () => {
    // The core has no idea which tool names belong to a profile's own tools: the
    // active profile's `tools.isToolResultFailure` decides, exactly as it does live.
    const events = [
      { type: 'tool/call', time: 10, data: { callId: 's1', name: 'scout', arguments: '{"question":"q"}' } },
      { type: 'tool/result', time: 20, data: { message: { toolCallId: 's1', content: [{ type: 'text', text: 'success: false\nSummary: nope' }] } } },
      { type: 'tool/call', time: 30, data: { callId: 's2', name: 'scout', arguments: '{"question":"q2"}' } },
      { type: 'tool/result', time: 40, data: { message: { toolCallId: 's2', content: [{ type: 'text', text: 'success: true\nSummary: found it' }] } } },
    ]
    const flare = replayEvents(events, counter(), Number.POSITIVE_INFINITY,
      (name, output) => flareProfile.tools?.isToolResultFailure?.(name, output) === true)
    expect(flare.items.filter(item => item.kind === 'tool-result')).toMatchObject([
      { name: 'scout', status: 'error' },
      { name: 'scout', status: 'ok' },
    ])
    // Without a profile (the plain DST core) the same envelope is an ordinary result.
    const plain = replayEvents(events, counter())
    expect(plain.items.filter(item => item.kind === 'tool-result')).toMatchObject([
      { name: 'scout', status: 'ok' },
      { name: 'scout', status: 'ok' },
    ])
  })

  it('places a compaction notice after the prompt of the turn being compacted and skips the checkpoint message', () => {
    const replayed = replayEvents([
      { type: 'turn/start', time: 1000, data: { turn: 1 } },
      { type: 'user/message', time: 1001, data: { content: [{ type: 'text', text: 'earlier' }], source: { kind: 'user' } } },
      { type: 'assistant/message', time: 1100, data: { message: { content: [{ type: 'text', text: 'earlier answer' }] } } },
      { type: 'turn/end', time: 1200, data: { reason: { kind: 'completed' } } },
      { type: 'turn/start', time: 2000, data: { turn: 2 } },
      { type: 'compaction/start', time: 2001, data: { compactionId: 'c1' } },
      { type: 'compaction/end', time: 2002, data: { compactionId: 'c1' } },
      { type: 'user/message', time: 2003, data: { content: [{ type: 'text', text: 'This is an automatically generated checkpoint' }], source: { kind: 'compact-checkpoint' } } },
      { type: 'user/message', time: 2004, data: { content: [{ type: 'text', text: 'next question' }], source: { kind: 'user' } } },
      { type: 'assistant/message', time: 2100, data: { message: { content: [{ type: 'text', text: 'next answer' }] } } },
      { type: 'turn/end', time: 2200, data: { reason: { kind: 'completed' } } },
    ], counter())
    expect(replayed.items.map(item => item.kind)).toEqual([
      'user', 'assistant', 'turn-end', 'user', 'notice', 'assistant', 'turn-end',
    ])
    expect(replayed.items[4]).toMatchObject({ kind: 'notice', style: 'dim', text: 'Context compacted · earlier turns summarized for the model' })
  })

  it('falls back to the first prompt for the title and keeps only the last maxTurns turns', () => {
    const events: unknown[] = []
    for (let turn = 1; turn <= 3; turn++) {
      events.push({ type: 'turn/start', time: turn * 1000, data: { turn } })
      events.push({ type: 'user/message', time: turn * 1000 + 1, data: { content: [{ type: 'text', text: `q${turn}` }], source: { kind: 'user' } } })
      events.push({ type: 'assistant/message', time: turn * 1000 + 2, data: { message: { content: [{ type: 'text', text: `a${turn}` }] } } })
      events.push({ type: 'turn/end', time: turn * 1000 + 3, data: { reason: { kind: 'completed' } } })
    }
    const replayed = replayEvents(events, counter(), 2)
    expect(replayed.title).toBe('q1')
    expect(replayed.turns).toBe(2)
    expect(replayed.hiddenTurns).toBe(1)
    expect(replayed.items.filter(item => item.kind === 'user').map(item => (item as { text: string }).text)).toEqual(['q2', 'q3'])
  })

  it('replays every turn by default, with no 40-turn cap', () => {
    const events: unknown[] = []
    for (let turn = 1; turn <= 60; turn++) {
      events.push({ type: 'turn/start', time: turn * 1000, data: { turn } })
      events.push({ type: 'user/message', time: turn * 1000 + 1, data: { content: [{ type: 'text', text: `q${turn}` }], source: { kind: 'user' } } })
      events.push({ type: 'turn/end', time: turn * 1000 + 2, data: { reason: { kind: 'completed' } } })
    }
    const replayed = replayEvents(events, counter())
    expect(replayed.turns).toBe(60)
    expect(replayed.hiddenTurns).toBe(0)
    expect(replayed.items.filter(item => item.kind === 'user')).toHaveLength(60)
    expect(replayed.title).toBe('q1')
  })

  it('keeps the latest non-empty session/title, not the first (rename and named fork)', () => {
    const events = [
      { type: 'session/title', seq: 1, time: 1, data: { title: 'First name' } },
      { type: 'turn/start', seq: 2, time: 1000, data: { turn: 1 } },
      { type: 'user/message', seq: 3, time: 1001, data: { content: [{ type: 'text', text: 'do the work' }], source: { kind: 'user' } } },
      { type: 'turn/end', seq: 4, time: 1200, data: { reason: { kind: 'completed' } } },
      // A rename mid-session …
      { type: 'session/title', seq: 5, time: 2000, data: { title: 'Renamed' } },
      // … a blank title (never erases the name) …
      { type: 'session/title', seq: 6, time: 2100, data: { title: '   ' } },
      // … and the title `/fork [name]` appends to the forked log.
      { type: 'session/title', seq: 7, time: 2200, data: { title: 'Fork branch' } },
    ]
    expect(replayEvents(events, counter()).title).toBe('Fork branch')
    expect(replayEvents(events.slice(0, 5), counter()).title).toBe('Renamed')
    expect(replayEvents(events.slice(0, 6), counter()).title).toBe('Renamed')
    // With no title at all the first prompt still names the session.
    const untitled = replayEvents(events.slice(1).filter(event => event.type !== 'session/title'), counter())
    expect(untitled.title).toBe('do the work')
  })

  it('records failed tool results and tolerates malformed events', () => {
    const replayed = replayEvents([
      null,
      'garbage',
      { type: 'turn/start', time: 10 },
      { type: 'tool/call', time: 11, data: { callId: 'x', name: 'read', arguments: '{}' } },
      { type: 'tool/result', time: 20, data: { message: { toolCallId: 'x', isError: true, content: [{ type: 'text', text: 'boom' }] }, error: { code: 'ENOENT' } } },
      { type: 'turn/end', time: 30, data: { reason: { kind: 'error', reason: { kind: 'provider' } } } },
    ], counter())
    expect(replayed.items.find(item => item.kind === 'tool-result')).toMatchObject({ status: 'error', errorText: 'ENOENT', output: 'boom' })
    expect(replayed.items.find(item => item.kind === 'turn-end')).toMatchObject({ outcome: 'error', reason: 'provider' })
  })
})
