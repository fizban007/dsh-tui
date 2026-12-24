import { describe, expect, it } from 'vitest'
import {
  activityLines, footerLine, helpCommandLines, helpGridLines, menuLines, pickerLines, profileShortcuts, SHORTCUTS,
  statusInfoLines, type Picker,
} from '../src/ui/chrome.js'
import { PALETTES } from '../src/ui/theme.js'
import type { SessionState } from '../src/ui/controller.js'
import type { ProfileExtension } from '../src/profiles/types.js'

const p = PALETTES.dark

function stateWith(extra: Partial<SessionState> = {}): SessionState {
  return {
    sessionId: 's', target: 'flare', profile: 'flare', cwd: '/tmp', title: '', route: { provider: 'flare', model: 'local-model' },
    status: 'idle', inFlight: false, items: [], live: { reasoning: '', text: '', tools: {} }, hint: '',
    thinking: 'titles', bridgeMethods: [], stepChars: 0, streamChars: 0, stopping: false, ...extra,
  }
}

function text(lines: Array<{ spans: Array<{ text: string }> }>): string[] {
  return lines.map(line => line.spans.map(span => span.text).join(''))
}

describe('footer (flare-code structure, freehand palette/flash)', () => {
  it('shows the badge, model, repo and hint when idle', () => {
    const line = footerLine(stateWith(), p, 100, { text: '? for shortcuts', flash: false })
    const text = line.spans.map(span => span.text).join('')
    expect(line.spans[0]).toMatchObject({ text: ' DSH ', bg: 'code', bold: true })
    expect(text.startsWith(' DSH  / flare local-model · tmp')).toBe(true)
    expect(text).toContain('? for shortcuts')
    expect(text.length).toBe(100)
  })
  it('names the active target in the slash segment', () => {
    const other = footerLine(stateWith({ target: 'freehand', profile: 'freehand' }), p, 100, { text: '? for shortcuts', flash: false }).spans.map(span => span.text).join('')
    expect(other.startsWith(' DSH  / freehand local-model')).toBe(true)
    const long = footerLine(stateWith({ target: 'a-very-long-target-name' }), p, 100, { text: '? for shortcuts', flash: false }).spans.map(span => span.text).join('')
    expect(long).toContain(' / a-very-long-tar… ')
  })
  it('adds the effort and hides the repo on narrower widths', () => {
    const state = stateWith({ route: { provider: 'flare', model: 'local-model', reasoningEffort: 'high' } })
    const wide = footerLine(state, p, 100, { text: '? for shortcuts', flash: false }).spans.map(span => span.text).join('')
    expect(wide).toContain(' · effort high')
    expect(wide).toContain(' · tmp')
    const narrow = footerLine(state, p, 80, { text: '? for shortcuts', flash: false }).spans.map(span => span.text).join('')
    expect(narrow).toContain(' · effort high')
    expect(narrow).not.toContain(' · tmp')
  })
  it('shows context as prompt tokens (input + cached) without a progress bar, plus cache hit and tokens per second', () => {
    const state = stateWith({ usage: { inputTokens: 50_000, outputTokens: 300, cacheReadTokens: 20_000 }, contextWindow: 200_000, tokensPerSec: 12.34 })
    const text = footerLine(state, p, 120, { text: '? for shortcuts', flash: false }).spans.map(span => span.text).join('')
    expect(text).toContain('12.3 tok/s')
    expect(text).toContain('context 35% 70.0K/200.0K')
    expect(text).toContain('hit 29%')
    expect(text).toContain('  │  ')
    expect(text).not.toContain('━')
    expect(text.length).toBe(120)
  })
  it('measures live tok/s over the active model step, not tool-wait time, and keeps the last step rate while waiting', () => {
    const now = Date.now()
    const streaming = stateWith({
      status: 'running', inFlight: true, runStartedAt: now - 60_000,
      streamStartedAt: now - 2_000, stepChars: 80, streamChars: 800, tokensPerSec: 12,
    })
    const live = footerLine(streaming, p, 120, { text: '? for shortcuts', flash: false }, now).spans.map(span => span.text).join('')
    expect(live).toContain('10.0 tok/s')
    const waiting = stateWith({
      status: 'running', inFlight: true, runStartedAt: now - 60_000,
      streamChars: 800, tokensPerSec: 42.5,
    })
    const waitingText = footerLine(waiting, p, 120, { text: '? for shortcuts', flash: false }, now).spans.map(span => span.text).join('')
    expect(waitingText).toContain('42.5 tok/s')
  })
  it('keeps a large reused flare prefix in the context instead of showing only the fresh delta', () => {
    const state = stateWith({ usage: { inputTokens: 2_000, outputTokens: 40, cacheReadTokens: 98_000 }, contextWindow: 200_000 })
    const text = footerLine(state, p, 120, { text: '? for shortcuts', flash: false }).spans.map(span => span.text).join('')
    expect(text).toContain('context 50% 100.0K/200.0K')
    expect(text).toContain('hit 98%')
  })
  it('shows the braille working spinner, elapsed seconds and the Esc hint while busy', () => {
    const state = stateWith({ status: 'running', inFlight: true, runStartedAt: Date.now() - 5000 })
    const text = footerLine(state, p, 100, { text: '? for shortcuts', flash: false }, Date.now()).spans.map(span => span.text).join('')
    expect(text).toMatch(/[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏] Working… 5s · Esc abort/)
    expect(text).not.toContain('? for shortcuts')
  })
  it('lets a flash take the hint spot in warn colour and clips it', () => {
    const line = footerLine(stateWith(), p, 100, { text: 'Copied 12 characters', flash: true })
    expect(line.spans.some(span => span.text.includes('Copied 12 characters') && span.color === 'warn')).toBe(true)
    const longText = footerLine(stateWith(), p, 40, { text: 'x'.repeat(200), flash: true }).spans.map(span => span.text).join('')
    expect(longText.length).toBeLessThanOrEqual(40)
  })
})

describe('menu (freehand _menu)', () => {
  it('marks the selected row with ❯ and accents it', () => {
    const lines = menuLines('/mod', p, 100, 0)
    expect(lines).toHaveLength(1)
    expect(lines[0]?.spans[0]).toMatchObject({ text: ' ❯ ', color: 'accent' })
    expect(text(lines)[0]).toContain('/model')
    expect(text(lines)[0]).toContain('switch the model')
  })
  it('pages long matches with "N of M · ↑↓ for more"', () => {
    const lines = menuLines('/', p, 100, 0)
    expect(lines.length).toBeGreaterThan(8)
    expect(text(lines).at(-1)).toBe('   1 of 20 · ↑↓ for more')
  })
  it('shows inside matches after starts-with matches', () => {
    expect(text(menuLines('/del', p, 100, 0))[0]).toContain('/model')
  })
  it('omits native commands the profile disables from the menu and /help', () => {
    const available = new Set(['/compact', '/permission'])
    expect(text(menuLines('/pl', p, 100, 0, available)).join('\n')).not.toContain('/plan')
    expect(text(menuLines('/go', p, 100, 0, available))).toEqual([])
    const help = helpCommandLines(100, available).map(spans => spans.map(span => span.text).join('')).join('\n')
    expect(help).not.toContain('/plan')
    expect(help).not.toContain('/goal')
    expect(help).toContain('/compact')
    expect(help).toContain('/sessions')
  })
  it('shows a profile\'s own commands and gates /preset on the capability', () => {
    const btw = { name: '/btw', about: 'side question', group: 'Conversation', kind: 'local' as const }
    expect(text(menuLines('/bt', p, 100, 0, undefined, [btw])).join('\n')).toContain('/btw')
    expect(menuLines('/bt', p, 100, 0)).toEqual([])
    // No `preset/list` capability: `/preset` is hidden from the menu and /help.
    expect(menuLines('/pre', p, 100, 0, undefined, undefined, ['session/list'])).toEqual([])
    const help = helpCommandLines(100, undefined, [btw], ['session/list'])
      .map(spans => spans.map(span => span.text).join('')).join('\n')
    expect(help).toContain('/btw')
    expect(help).not.toContain('/preset')
    const withCapability = helpCommandLines(100, undefined, undefined, ['preset/list'])
      .map(spans => spans.map(span => span.text).join('')).join('\n')
    expect(withCapability).toContain('/preset')
  })
})

describe('shortcut grid (freehand _help)', () => {
  it('lays the freehand shortcuts in columns and pages when needed', () => {
    expect(SHORTCUTS.some(([key]) => key === 'ctrl+d')).toBe(true)
    const grid = helpGridLines(p, 40, 12, 0, false)
    expect(text(grid.lines).join('\n')).toContain('commands')
    expect(grid.pages).toBeGreaterThan(1)
    expect(text(grid.lines).at(-1)).toContain('1/')
    const last = helpGridLines(p, 40, 12, grid.pages - 1, false)
    expect(text(last.lines).join('\n')).toContain('ctrl+d')
    expect(text(last.lines).join('\n')).toContain('quit')
    expect(text(last.lines).at(-1)).toContain('↑↓ more · esc close')
  })
  it('keeps the core esc wording and lets a profile replace or extend the grid', () => {
    expect(SHORTCUTS.find(([key]) => key === 'esc')?.[1]).toBe('stop the model')
    const flare = profileShortcuts({ esc: 'stop the model or /btw' }, [['ctrl+b', 'btw']])
    expect(flare.find(([key]) => key === 'esc')?.[1]).toBe('stop the model or /btw')
    expect(flare.at(-1)).toEqual(['ctrl+b', 'btw'])
    // Every other row is the core grid unchanged.
    expect(flare.filter(([key]) => key !== 'esc').slice(0, -1)).toEqual(SHORTCUTS.filter(([key]) => key !== 'esc'))
    // Without a profile the grid is the core one.
    expect(profileShortcuts()).toEqual(SHORTCUTS)
  })
})

describe('picker (freehand picker_body)', () => {
  const picker: Picker = {
    action: 'model', title: 'Model', subtitle: 'Used for this session and new ones',
    rows: [
      { label: 'flare/local-model', detail: 'current', value: 'flare\0local-model' },
      { label: 'flare/other', value: 'flare\0other' },
    ],
    index: 0, filter: '', filterable: true, allowTyped: true,
  }
  it('draws the title, subtitle, banded selected row and key hint', () => {
    const { lines, index } = pickerLines(picker, p, 100)
    const out = text(lines)
    expect(index).toBe(0)
    expect(out[0]).toBe(' Model')
    expect(out[1]).toBe(' Used for this session and new ones')
    const selected = lines.find(line => line.spans[0]?.text === ' ❯ ')
    expect(selected).toBeDefined()
    expect(selected?.spans.every(span => span.bg === 'band')).toBe(true)
    expect(out.at(-1)).toBe(' ↑↓ move · enter select · esc cancel · type to filter')
  })
  it('reports which picker line belongs to which row for click handling', () => {
    const { lines, lineRows } = pickerLines(picker, p, 100)
    expect(lineRows.length).toBe(lines.length)
    const firstRow = lineRows.indexOf(0)
    const secondRow = lineRows.indexOf(1)
    expect(firstRow).toBeGreaterThan(0)
    expect(secondRow).toBeGreaterThan(firstRow)
    expect(lineRows.filter(row => row === 0)).toHaveLength(1)
    expect(lineRows.at(-1)).toBe(-1)
    expect(lineRows[0]).toBe(-1)
  })
  it('clips a long flash to one footer row', () => {
    const line = footerLine(stateWith(), p, 40, { text: 'x'.repeat(200), flash: true })
    const width = line.spans.reduce((sum, span) => sum + span.text.length, 0)
    expect(width).toBeLessThanOrEqual(40)
  })
  it('filters rows and offers typed names for the model picker', () => {
    const typed = pickerLines({ ...picker, filter: 'my-model', index: 0 }, p, 100)
    expect(text(typed.lines).join('\n')).toContain('Use “my-model”')
    expect(text(typed.lines).join('\n')).toContain('a name the service did not list')
    const filtered = pickerLines({ ...picker, filter: 'other', index: 0 }, p, 100)
    const rowsOut = text(filtered.lines)
    expect(rowsOut.some(line => line.includes('flare/other'))).toBe(true)
    expect(rowsOut.some(line => line.includes('flare/local-model'))).toBe(false)
    // the selection reported back is the row the filter leaves visible, never a hidden one
    expect(filtered.index).toBe(1)
  })
  it('reports no selection when the filter hides every row (audit B2)', () => {
    // A filter that matches nothing used to fall back to row 0, so Enter could pick
    // a session, permission or model the user could not see.
    const empty = pickerLines({ ...picker, filter: 'zzz-nothing', index: 0, allowTyped: false }, p, 100)
    expect(empty.index).toBeUndefined()
    const out = text(empty.lines)
    expect(out.some(line => line.includes('nothing matches'))).toBe(true)
    expect(out.some(line => line.startsWith(' ❯'))).toBe(false)
    // no row is banded either
    expect(empty.lines.every(line => line.spans.every(span => span.bg === undefined))).toBe(true)
    // and the rows are still clickable by line — they just are not selected
    expect(empty.lineRows.every(row => row === -1)).toBe(true)
    // a filter that hides the current selection still selects the first visible row
    const narrow = pickerLines({ ...picker, filter: 'other', index: 0, allowTyped: false }, p, 100)
    expect(narrow.index).toBe(1)
  })
})

describe('activity (freehand activity line)', () => {
  it('shows the dot, what it is doing, the clock/tokens/esc tail and the ┆ rule', () => {
    const state = stateWith({ status: 'running', inFlight: true, runStartedAt: Date.now() - 2000, streamChars: 40 })
    const out = text(activityLines(state, p, 100, Date.now()))
    expect(out[0]).toBe(' ┆')
    expect(out[1]).toMatch(/^ ● Thinking|^ ● \S+…/)
    expect(out[1]).toContain('esc to interrupt')
    expect(out[1]).toContain('↓ 10 tokens')
    expect(out[2]).toBe('')
  })
  it('shows flare worker progress in the activity line', () => {
    const items = [{ id: 1, kind: 'tool-call' as const, callId: 'w', name: 'scout', args: '{"question":"q"}', startedAt: Date.now() - 1000 }]
    const state = stateWith({
      status: 'running', inFlight: true, items,
      workerProgress: { w: { kind: 'scout', phase: 'tool', round: 2, tool: 'read', summary: 'a.ts:1-2', steps: ['round 2', 'read a.ts:1-2'] } },
    })
    const out = text(activityLines(state, p, 100, Date.now()))
    expect(out[1]).toContain('Scouting · read a.ts:1-2')
  })
  it('labels the worker activity line from its newest rolled row', () => {
    const items = [{ id: 1, kind: 'tool-call' as const, callId: 'w', name: 'scout', args: '{"question":"q"}', startedAt: Date.now() - 1000 }]
    // a lane renders tool calls only: the label is the newest rolled row
    const state = stateWith({
      status: 'running', inFlight: true, items,
      workerProgress: {
        w: {
          kind: 'scout', phase: 'tool', round: 2, steps: ['round 2', 'read a.ts:1-2'],
          roll: [{ kind: 'step', text: 'round 2' }, { kind: 'step', text: 'read a.ts:1-2', tool: 'read', args: 'a.ts:1-2' }],
        },
      },
    })
    const out = text(activityLines(state, p, 100, Date.now()))
    expect(out[1]).toContain('Scouting · read a.ts:1-2')
  })
  it('labels the activity line from the newest tool call, never from shell output', () => {
    const items = [{ id: 1, kind: 'tool-call' as const, callId: 'w', name: 'scout', args: '{"question":"q"}', startedAt: Date.now() - 1000 }]
    const state = stateWith({
      status: 'running', inFlight: true, items,
      workerProgress: {
        w: {
          kind: 'scout', phase: 'output', round: 2, steps: ['round 2', 'shell pnpm test'],
          roll: [{ kind: 'step', text: 'shell pnpm test' }, { kind: 'output', text: 'src/a.test.ts:12:1  expected 1 to be 2' }],
        },
      },
    })
    const out = text(activityLines(state, p, 100, Date.now()))
    expect(out[1]).toContain('Scouting · shell pnpm test')
    expect(out[1]).not.toContain('src/a.test.ts')
  })
  it('labels the worker activity line from its live reasoning before the newest tool call', () => {
    const items = [{ id: 1, kind: 'tool-call' as const, callId: 'w', name: 'scout', args: '{"question":"q"}', startedAt: Date.now() - 1000 }]
    const progress = {
      kind: 'scout', phase: 'reasoning', round: 2, steps: ['round 2', 'read a.ts:1-2'],
      roll: [{ kind: 'step' as const, text: 'read a.ts:1-2', tool: 'read', args: 'a.ts:1-2' }],
    }
    // the model's own `**Title**` line wins
    const titled = stateWith({
      status: 'running', inFlight: true, items,
      workerProgress: { w: { ...progress, reasoning: '**Tracing the retry helper**\nthe read showed nothing' } },
    })
    expect(text(activityLines(titled, p, 100, Date.now()))[1]).toContain('Scouting · Tracing the retry helper')
    // otherwise the first line of its thinking
    const untitled = stateWith({
      status: 'running', inFlight: true, items,
      workerProgress: { w: { ...progress, reasoning: 'Checking the failing test\nmore detail' } },
    })
    const line = text(activityLines(untitled, p, 100, Date.now()))[1]
    expect(line).toContain('Scouting · Checking the failing test')
    expect(line).not.toContain('more detail')
    // no reasoning yet: the newest tool call, as before
    const quiet = stateWith({ status: 'running', inFlight: true, items, workerProgress: { w: progress } })
    expect(text(activityLines(quiet, p, 100, Date.now()))[1]).toContain('Scouting · read a.ts:1-2')
  })
  it('shows a running /btw side question with its clock and cancel hint', () => {
    const items = [{ id: 1, kind: 'btw' as const, btwId: 'btw-1', question: 'where?', status: 'running' as const, steps: ['read a.ts:1-2'], startedAt: Date.now() - 2000 }]
    const out = text(activityLines(stateWith({ items }), p, 100, Date.now()))
    expect(out[1]).toContain('btw · read a.ts:1-2')
    expect(out[1]).toContain('esc to cancel')
    const settled = text(activityLines(stateWith({ items: [{ ...items[0], status: 'cancelled' as const }] }), p, 100, Date.now()))
    expect(settled).toEqual([])
    // While the bridge is being asked the line stays, with the hint that says so.
    const cancelling = text(activityLines(stateWith({ items: [{ ...items[0], status: 'cancelling' as const }] }), p, 100, Date.now()))
    expect(cancelling[1]).toContain('btw · read a.ts:1-2')
    expect(cancelling[1]).toContain('cancelling')
    expect(cancelling[1]).not.toContain('esc to cancel')
  })
  it('shows the running bash command with its clock', () => {
    const items = [{ id: 1, kind: 'tool-call' as const, callId: 'c', name: 'bash', args: '{"command":"sleep 3"}', startedAt: Date.now() - 1000 }]
    const out = text(activityLines(stateWith({ status: 'running', inFlight: true, items }), p, 100, Date.now()))
    expect(out[1]).toContain('Running…')
    expect(out.join('\n')).toContain('$ sleep 3')
  })
})

describe('help command & status info', () => {
  it('prints commands with descriptions then the key grid', () => {
    const out = helpCommandLines(100).map(spans => spans.map(span => span.text).join('')).join('\n')
    expect(out).toContain('/model')
    expect(out).toContain('switch the model')
    expect(out).toContain('Keys')
    expect(out).toContain('these keys')
  })
  it('prints status rows with a dim label column and a gap before the value', () => {
    const lines = statusInfoLines([['Model', 'local-model · high · flare'], ['Capabilities', 'stock (no extensions)']])
    expect(lines[0]).toEqual([{ text: 'Model         ', dim: true }, { text: 'local-model · high · flare' }])
    expect(lines[1]).toEqual([{ text: 'Capabilities  ', dim: true }, { text: 'stock (no extensions)' }])
  })
})

describe('footer badges through the profile seam (review fix)', () => {
  it('appends the profile badges to the left group and leaves the core footer bare', () => {
    const profile = {
      id: 'probe',
      chrome: { footerBadges: () => [{ text: ' · plan', color: 'warn' as const }, { text: ' · 2 jobs', dim: true }] },
    } as unknown as ProfileExtension
    const hint = { text: '? for shortcuts', flash: false }
    const withBadges = footerLine(stateWith(), p, 120, hint, 0, profile)
    const badgesText = withBadges.spans.map(span => span.text).join('')
    expect(badgesText).toContain(' · plan')
    expect(badgesText).toContain(' · 2 jobs')
    // Left side: after the core identity spans (badge target, model, effort, repo) and
    // before the right-hand hint.
    expect(badgesText.indexOf(' · plan')).toBeGreaterThan(badgesText.indexOf('local-model'))
    expect(badgesText.indexOf(' · plan')).toBeLessThan(badgesText.indexOf('? for shortcuts'))
    expect(withBadges.spans.find(span => span.text === ' · plan')).toMatchObject({ color: 'warn' })

    // No profile (or one without the hook): the core footer carries no badge of its own.
    const bare = footerLine(stateWith(), p, 120, hint, 0).spans.map(span => span.text).join('')
    expect(bare).not.toContain(' · plan')
    const plainProfile = footerLine(stateWith(), p, 120, hint, 0, { id: 'plain' } as unknown as ProfileExtension)
      .spans.map(span => span.text).join('')
    expect(plainProfile).toBe(bare)

    // Badges count toward the left group's width, so a narrow footer clips instead of overflowing.
    const narrow = footerLine(stateWith(), p, 40, hint, 0, profile).spans.map(span => span.text).join('')
    for (const line of narrow.split('\n')) expect([...line].length).toBeLessThanOrEqual(40)
  })
})

describe('chrome row decoration (mouse selection skips the markers)', () => {
  it('marks the menu selection pointer and picker rows', () => {
    expect(menuLines('/model', p, 100, 0)[0]?.decor).toBe(3)
    // the paged footer row is indented by the same marker width
    const all = menuLines('/', p, 100, 0)
    expect(all.length).toBeGreaterThan(8)
    expect(all.at(-1)?.decor).toBe(3)
    const picker: Picker = {
      action: 'model', title: 'Model', subtitle: 'Used for this session',
      rows: [{ label: 'flare/a', value: 'a' }, { label: 'flare/b', value: 'b' }],
      index: 0, filter: '', filterable: true, allowTyped: true,
    }
    const { lines } = pickerLines(picker, p, 100)
    const rows = lines.filter(line => line.click === undefined && line.spans.some(span => span.text.includes('flare/')))
    expect(rows.length).toBeGreaterThan(0)
    for (const row of rows) expect(row.decor).toBe(3)
    expect(lines.find(line => line.spans[0]?.text === ' Model')?.decor).toBe(1)
  })
})
