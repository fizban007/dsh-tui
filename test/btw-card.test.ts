import { describe, expect, it } from 'vitest'
import {
  askBtwWith, btwCardMarkdown, cancelBtwWith, renderBtwCard, settleRejectedBtw, type BtwItem,
} from '../src/profiles/btw.js'
import { askDstBtw } from '../src/profiles/dst/state.js'
import { askBtw } from '../src/profiles/flare/state.js'
import type { Item } from '../src/core/session.js'
import { cellWidth, plain, type RenderedLine } from '../src/ui/text.js'
import { makeProfileHost, stateWith } from './support/fixtures.js'

const CANCEL_METHOD = 'dst/btw-cancel'
const MISSING_CAPABILITY = 'btw cancel needs the dsh-tui bridge in this profile'

/** One `/btw` card as the controller appends it. */
function btwItem(patch: Partial<BtwItem> = {}): BtwItem {
  return {
    id: 1,
    kind: 'btw',
    btwId: 'btw-1',
    question: 'where is the parser?',
    status: 'running',
    steps: [],
    startedAt: 0,
    ...patch,
  }
}

/** Every row of a card must be a single screen row no wider than the viewport. */
function expectRowWidths(rows: RenderedLine[], width: number): void {
  for (const row of rows) {
    const text = plain(row.spans)
    expect(cellWidth(text), `row wider than ${width}: ${JSON.stringify(text)}`).toBeLessThanOrEqual(width)
    if (row.decor !== undefined) {
      expect(row.decor, `decor wider than ${width}`).toBeLessThanOrEqual(width)
      expect(row.decor).toBeGreaterThanOrEqual(0)
    }
  }
}

describe('cancelBtwWith session-switch guards (M3)', () => {
  it('drops a cancel completion that lands after the session switched', async () => {
    const fake = makeProfileHost(stateWith([btwItem()], { sessionId: 's1', bridgeMethods: [CANCEL_METHOD] }))
    let release: (value: unknown) => void = () => {}
    fake.host.request = () => new Promise((resolve) => { release = resolve })
    const otherCard = btwItem({ id: 9, btwId: 'btw-9', question: 'another session', status: 'running' })

    const pending = cancelBtwWith(fake.host, CANCEL_METHOD, MISSING_CAPABILITY)
    // In flight: the card is `cancelling`, not yet cancelled.
    expect(fake.snapshot().items[0]).toMatchObject({ status: 'cancelling' })

    // The user switches sessions while the RPC is in flight: the card and any notice the
    // stale cancel would touch now belong to a different session.
    fake.host.set({ sessionId: 's2', items: [otherCard] })
    release({ cancelled: 1 })

    expect(await pending).toBe(false)
    expect(fake.snapshot().items).toEqual([otherCard])
    expect(fake.snapshot().items[0]).toMatchObject({ status: 'running' })
    expect(fake.notices).toEqual([])
  })

  it('does not move a stale card back to running or note a failure after a switch', async () => {
    const fake = makeProfileHost(stateWith([btwItem()], { sessionId: 's1', bridgeMethods: [CANCEL_METHOD] }))
    let reject: (error: Error) => void = () => {}
    fake.host.request = () => new Promise((_resolve, failure) => { reject = failure })
    const otherCard = btwItem({ id: 9, btwId: 'btw-9', question: 'another session', status: 'running' })

    const pending = cancelBtwWith(fake.host, CANCEL_METHOD, MISSING_CAPABILITY)
    fake.host.set({ sessionId: 's2', items: [otherCard] })
    reject(new Error('bridge down'))

    expect(await pending).toBe(false)
    expect(fake.snapshot().items).toEqual([otherCard])
    expect(fake.notices).toEqual([])
  })

  it('does not note "nothing was running" in the new session when the bridge cancelled zero', async () => {
    const fake = makeProfileHost(stateWith([btwItem()], { sessionId: 's1', bridgeMethods: [CANCEL_METHOD] }))
    let release: (value: unknown) => void = () => {}
    fake.host.request = () => new Promise((resolve) => { release = resolve })
    const otherCard = btwItem({ id: 9, btwId: 'btw-9', question: 'another session', status: 'running' })

    const pending = cancelBtwWith(fake.host, CANCEL_METHOD, MISSING_CAPABILITY)
    fake.host.set({ sessionId: 's2', items: [otherCard] })
    release({ cancelled: 0 })

    expect(await pending).toBe(false)
    expect(fake.notices).toEqual([])
    expect(fake.snapshot().items).toEqual([otherCard])
  })

  it('cancels the card normally when the session does not change', async () => {
    const fake = makeProfileHost(stateWith([btwItem()], { sessionId: 's1', bridgeMethods: [CANCEL_METHOD] }))
    fake.host.request = async () => ({ cancelled: 1 })

    expect(await cancelBtwWith(fake.host, CANCEL_METHOD, MISSING_CAPABILITY)).toBe(true)
    expect(fake.snapshot().items[0]).toMatchObject({ kind: 'btw', status: 'cancelled' })
    expect(fake.notices).toEqual([])
  })
})

describe('renderBtwCard width clamping (M5)', () => {
  const variants: Array<{ name: string; item: BtwItem }> = [
    {
      name: 'running with live steps and shell output',
      item: btwItem({ status: 'running', steps: ['read src/parser.ts:1-40'], shellOutput: ['rg --files src'] }),
    },
    { name: 'cancelling', item: btwItem({ status: 'cancelling', steps: ['read src/a.ts:1-2'] }) },
    {
      name: 'done with Markdown body',
      item: btwItem({ status: 'done', output: '# Heading\n\nA paragraph much wider than a narrow viewport.\n' }),
    },
    {
      name: 'done with a plain summary body',
      item: btwItem({ status: 'done', output: 'success: true\nSummary: the parser lives in src/parser.ts and reads tokens.' }),
    },
    { name: 'error', item: btwItem({ status: 'error', output: 'boom: a long failure message that wraps over rows' }) },
    { name: 'cancelled', item: btwItem({ status: 'cancelled' }) },
    {
      name: 'long question',
      item: btwItem({ question: 'a very long question that could never fit in ten columns at all', status: 'running' }),
    },
  ]

  it('keeps every row within a 10-column viewport', () => {
    for (const { name, item } of variants) {
      for (const width of [10, 12, 20, 40]) {
        for (const inTurn of [false, true]) {
          const rows = renderBtwCard(item, width, { inTurn })
          expect(rows.length, `${name} @ ${width} produced no rows`).toBeGreaterThan(0)
          for (const row of rows) {
            const text = plain(row.spans)
            expect(
              cellWidth(text),
              `${name} @ width ${width}${inTurn ? ' (in turn)' : ''}: row ${cellWidth(text)} cells: ${JSON.stringify(text)}`,
            ).toBeLessThanOrEqual(width)
            if (row.decor !== undefined) {
              expect(row.decor, `${name} @ width ${width}: decor ${row.decor}`).toBeLessThanOrEqual(width)
              expect(row.decor).toBeGreaterThanOrEqual(0)
            }
          }
        }
      }
    }
  })

  it('clamps a collapsed card header to the viewport too', () => {
    const folds = { tools: new Map<string, boolean>([['btw-card:btw-1', false]]) }
    for (const width of [10, 14, 30]) {
      const rows = renderBtwCard(
        btwItem({ status: 'running', question: 'where is the parser and how does it read tokens?' }),
        width,
        { folds },
      )
      expect(rows).toHaveLength(1)
      expectRowWidths(rows, width)
    }
  })

  it('clamps rows a profile-provided settled body returns', () => {
    const rows = renderBtwCard(btwItem({ status: 'done', output: 'body' }), 10, {
      renderSettledBody: () => [
        { spans: [{ text: `${'x'.repeat(40)}` }, { text: `${'y'.repeat(20)}` }], decor: 7 },
        { spans: [{ text: 'wide custom row', bold: true }], decor: 12 },
      ],
    })
    expect(rows.length).toBeGreaterThan(2)
    expectRowWidths(rows, 10)
    // The settled body still reached the card: a clamped custom row carries its text.
    expect(rows.some(row => plain(row.spans).includes('xxxx'))).toBe(true)
  })
})

/**
 * A profile host whose `append` really lands the item in state, so a `/btw` request that
 * appends its own card can be driven end to end.
 */
function btwHost(bridgeMethods: string[]): ReturnType<typeof makeProfileHost> {
  const fake = makeProfileHost(stateWith([], { sessionId: 's1', bridgeMethods }))
  fake.host.append = (item) => { fake.host.set({ items: [...fake.host.state.items, item as Item] }) }
  return fake
}

describe('btw card rejection settlement (v0.5.2 L4)', () => {
  const profiles = [
    { name: 'dst', ask: askDstBtw, methods: ['dst/btw', 'dst/btw-cancel'], request: 'dst/btw', cancel: 'dst/btw-cancel' },
    { name: 'flare', ask: askBtw, methods: ['flare/btw', 'flare/btw-cancel'], request: 'flare/btw', cancel: 'flare/btw-cancel' },
  ]
  for (const profile of profiles) {
    it(`settles a cancelling ${profile.name} card when the request rejects, so a racing { cancelled: 0 } cannot revive it`, async () => {
      const fake = btwHost([...profile.methods])
      let rejectRequest: (error: Error) => void = () => {}
      let answerCancel: (value: unknown) => void = () => {}
      fake.host.request = (method: string) => {
        if (method === profile.request) return new Promise((_resolve, reject) => { rejectRequest = reject })
        return new Promise((resolve) => { answerCancel = resolve })
      }

      const pending = profile.ask(fake.host, 'why is it slow?')
      expect(fake.snapshot().items[0]).toMatchObject({ status: 'running' })

      // Esc: the card moves to `cancelling` while the cancel RPC is in flight.
      const cancel = cancelBtwWith(fake.host, profile.cancel, MISSING_CAPABILITY)
      expect(fake.snapshot().items[0]).toMatchObject({ status: 'cancelling' })

      // The run ends first: its rejection is the card's real end, not a status to keep.
      rejectRequest(new Error('btw cancelled'))
      await pending
      expect(fake.snapshot().items[0]).toMatchObject({ status: 'cancelled' })

      // The cancel RPC then answers zero (nothing left to cancel). A card still in
      // `cancelling` would be moved back to `running` here and stick there forever.
      answerCancel({ cancelled: 0 })
      await cancel
      expect(fake.snapshot().items[0]).toMatchObject({ status: 'cancelled' })
      // Nothing failed: the card's own rejection settled it before the cancel answered.
      expect(fake.notices.filter(notice => notice.style === 'err')).toEqual([])
    })
  }

  it('settles a cancelling card as error when the request rejects with a real failure', async () => {
    const fake = btwHost(['dst/btw', 'dst/btw-cancel'])
    let rejectRequest: (error: Error) => void = () => {}
    let answerCancel: (value: unknown) => void = () => {}
    fake.host.request = (method: string) => {
      if (method === 'dst/btw') return new Promise((_resolve, reject) => { rejectRequest = reject })
      return new Promise((resolve) => { answerCancel = resolve })
    }
    const pending = askDstBtw(fake.host, 'why is it slow?')
    const cancel = cancelBtwWith(fake.host, 'dst/btw-cancel', MISSING_CAPABILITY)
    expect(fake.snapshot().items[0]).toMatchObject({ status: 'cancelling' })
    rejectRequest(new Error('bridge went away'))
    await pending
    expect(fake.snapshot().items[0]).toMatchObject({ status: 'error', output: 'btw failed: bridge went away' })
    answerCancel({ cancelled: 0 })
    await cancel
    expect(fake.snapshot().items[0]).toMatchObject({ status: 'error' })
  })

  it('shares the request lifecycle while keeping each profile\'s status mapping and error prefix', async () => {
    // Flare parses a `scout` envelope for the card status; DST keeps a plain answer `done`.
    const flare = btwHost(['flare/btw'])
    flare.host.request = async () => ({ output: 'success: false\nSummary: worker failed' })
    await askBtw(flare.host, 'why?')
    expect(flare.snapshot().items[0]).toMatchObject({
      status: 'error', output: 'success: false\nSummary: worker failed',
    })

    const dst = btwHost(['dst/btw'])
    dst.host.request = async () => ({ output: 'success: false\nSummary: plain answer' })
    await askDstBtw(dst.host, 'why?')
    expect(dst.snapshot().items[0]).toMatchObject({
      status: 'done', output: 'success: false\nSummary: plain answer',
    })

    const custom = btwHost(['custom/btw'])
    custom.host.request = async () => { throw new Error('boom') }
    await askBtwWith(custom.host, 'why?', {
      method: 'custom/btw',
      missingCapabilityNotice: 'needs custom/btw',
      errorPrefix: 'custom btw failed',
    })
    expect(custom.snapshot().items[0]).toMatchObject({ status: 'error', output: 'custom btw failed: boom' })
  })

  it('never revives a card that already settled', () => {
    const done = btwItem({ status: 'done', output: 'answer' })
    expect(settleRejectedBtw(done, 'btw cancelled', 10)).toBe(done)
    const cancelled = btwItem({ status: 'cancelled' })
    expect(settleRejectedBtw(cancelled, 'boom', 10)).toBe(cancelled)
    const failed = btwItem({ status: 'error', output: 'btw failed: earlier' })
    expect(settleRejectedBtw(failed, 'later', 10)).toBe(failed)
    // A card still mid-cancel settles to the run's real outcome.
    expect(settleRejectedBtw(btwItem({ status: 'cancelling' }), 'btw cancelled', 25))
      .toMatchObject({ status: 'cancelled', durationMs: 25 })
    expect(settleRejectedBtw(btwItem({ status: 'cancelling' }), 'boom', 25))
      .toMatchObject({ status: 'error', output: 'btw failed: boom', durationMs: 25 })
  })
})

describe('btw card Markdown export safety (v0.5.2 L5)', () => {
  it('keeps an injected question on one escaped line', () => {
    const markdown = btwCardMarkdown(btwItem({
      question: 'why?\n\n## Heading\n```js\nrun()\n```',
      status: 'done',
      durationMs: 500,
    }))
    expect(markdown).toContain('**Question:** why? \\#\\# Heading \\`\\`\\`js run() \\`\\`\\`')
    // No heading and no code fence opened by the question itself.
    expect(markdown).not.toContain('\n## Heading')
    expect(markdown.split('\n').some(line => line.trimStart().startsWith('```'))).toBe(false)
  })

  it('leaves an ordinary question as plain prose', () => {
    const markdown = btwCardMarkdown(btwItem({ status: 'done', durationMs: 500 }))
    expect(markdown).toContain('**Question:** where is the parser?')
  })
})
