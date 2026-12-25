import { describe, expect, it } from 'vitest'
import { cancelBtwWith, renderBtwCard, type BtwItem } from '../src/profiles/btw.js'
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
