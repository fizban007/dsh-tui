import { describe, expect, it } from 'vitest'
import {
  applyProfileOverlayKeyResult, clampOverlayScroll, clampProfileOverlayAutoRefreshMs,
  clampProfileOverlayScroll, normalizeProfileOverlayKey, overlayMaxScroll, profileOverlayFooter,
  profileOverlayHeader, profileOverlayMaxScroll, profileOverlayTab, profileOverlayTabIndex,
  profileOverlayTabLines, type ProfileOverlayTab,
} from '../src/ui/profile-overlay.js'
import { cellWidth, plain, type RenderedLine } from '../src/ui/text.js'
import type { ProfileOverlaySpec } from '../src/profiles/types.js'

const tab = (id: string, label: string, lines: RenderedLine[] = []): ProfileOverlayTab => ({
  id, label, render: () => lines,
})

const spec: ProfileOverlaySpec = {
  title: 'Timeline',
  tabs: [tab('tasks', 'Tasks'), tab('reports', 'Reports')],
}

function expectSafeRow(line: RenderedLine, width: number, label: string): void {
  const text = plain(line.spans)
  expect(text, `${label}: embedded newline in ${JSON.stringify(text)}`).not.toMatch(/[\r\n]/)
  expect(cellWidth(text), `${label}: width ${cellWidth(text)} > ${width}: ${JSON.stringify(text)}`)
    .toBeLessThanOrEqual(Math.max(0, width))
  if (line.decor !== undefined) expect(line.decor, `${label}: decor exceeds width`).toBeLessThanOrEqual(width)
}

describe('profile overlay chrome helpers', () => {
  it('renders a width-safe header with title and bracketed active tab', () => {
    const header = profileOverlayHeader(spec, 0, 80)
    expectSafeRow(header, 80, 'header')
    const text = plain(header.spans)
    expect(text).toContain('Timeline')
    expect(text).toContain('[Tasks]')
    expect(text).toContain('Reports')
    const reports = plain(profileOverlayHeader(spec, 1, 80).spans)
    expect(reports).toContain('[Reports]')
    expect(reports).not.toContain('[Tasks]')
    // Out-of-range tab indexes clamp to a valid tab.
    expect(plain(profileOverlayHeader(spec, 99, 80).spans)).toContain('[Reports]')
    expect(plain(profileOverlayHeader(spec, -3, 80).spans)).toContain('[Tasks]')
  })

  it('sanitizes and clamps the header at every width', () => {
    const dirty: ProfileOverlaySpec = {
      title: '\u001b[31mTim\u001b[0meline\u202e\nPlan',
      tabs: [tab('tasks', '\u001b[32mTasks\u001b[0m'), tab('reports', 'Re\tports')],
    }
    for (let width = 0; width <= 100; width += 1) {
      const header = profileOverlayHeader(dirty, 0, width)
      expectSafeRow(header, width, `header@${width}`)
      expect(plain(header.spans)).not.toContain('\u001b')
      expect(plain(header.spans)).not.toContain('\u202e')
      expect(plain(header.spans)).not.toMatch(/[\r\n\t]/)
    }
    const zero = profileOverlayHeader(dirty, 0, 0)
    expect(zero.spans).toEqual([])
    expect(zero.decor).toBe(0)
    // A title-only spec with no tabs still renders a safe row.
    const bare = profileOverlayHeader({ title: 'Only', tabs: [] }, 0, 20)
    expect(plain(bare.spans)).toContain('Only')
    expectSafeRow(bare, 20, 'header-bare')
  })

  it('renders scroll hints and the visible line range in the footer', () => {
    const footer = profileOverlayFooter(0, 120, 20, 100)
    expectSafeRow(footer, 100, 'footer')
    const text = plain(footer.spans)
    expect(text).toContain('Tab switch · r refresh · Esc close')
    expect(text).toContain('L1-20/120')
    expect(plain(profileOverlayFooter(100, 120, 20, 100).spans)).toContain('L101-120/120')
    expect(plain(profileOverlayFooter(999, 120, 20, 100).spans)).toContain('L101-120/120')
    expect(plain(profileOverlayFooter(-5, 120, 20, 100).spans)).toContain('L1-20/120')
    // Empty content reports L0-0/0 without dividing by zero.
    expect(plain(profileOverlayFooter(0, 0, 10, 100).spans)).toContain('L0-0/0')
    // Less content than the viewport shows the full range from line 1.
    expect(plain(profileOverlayFooter(0, 4, 10, 100).spans)).toContain('L1-4/4')
    // Overlays without reload omit the r hint.
    const noReload = plain(profileOverlayFooter(0, 50, 10, 100, false).spans)
    expect(noReload).toContain('Tab switch · Esc close')
    expect(noReload).not.toContain('r refresh')
  })

  it('clamps and sanitizes the footer at every width', () => {
    for (let width = 0; width <= 100; width += 1) {
      const footer = profileOverlayFooter(30, 500, 20, width)
      expectSafeRow(footer, width, `footer@${width}`)
      const text = plain(footer.spans)
      expect(text).not.toContain('\u001b')
      expect(text).not.toMatch(/[\r\n\t]/)
    }
    expect(plain(profileOverlayFooter(0, 10, 5, 0).spans)).toBe('')
  })

  it('merges sanitized profile footer hints before Esc close and clamps them to width', () => {
    const footer = profileOverlayFooter(0, 40, 10, 120, true, [
      'Enter transcript', '\u001b[31mc cancel\u001b[0m\u202e', 'b back\nhome', '   ', 42 as unknown as string,
    ])
    expectSafeRow(footer, 120, 'footer-with-hints')
    const text = plain(footer.spans)
    expect(text).toContain('Enter transcript')
    expect(text).toContain('c cancel')
    expect(text).toContain('b back home')
    expect(text).toContain('Esc close')
    expect(text.indexOf('Enter transcript')).toBeLessThan(text.indexOf('Esc close'))
    expect(text).not.toContain('\u001b')
    expect(text).not.toContain('\u202e')
    expect(text).not.toMatch(/[\r\n\t]/)
    // At narrow widths the profile hints are dropped rather than overflowing the row,
    // and the closing hint stays at the end of the chosen hint set.
    for (let width = 0; width <= 120; width += 1) {
      const narrow = profileOverlayFooter(0, 40, 10, width, true, ['Enter transcript', 'c cancel'])
      expectSafeRow(narrow, width, `footer-hints@${width}`)
      const plainNarrow = plain(narrow.spans)
      expect(plainNarrow).not.toContain('\u001b')
      expect(plainNarrow).not.toMatch(/[\r\n\t]/)
      if (width >= 60) expect(plainNarrow).toContain('Esc close')
    }
    // Without reload the r hint is omitted but profile hints remain merged.
    const noReload = plain(profileOverlayFooter(0, 40, 10, 120, false, ['b back']).spans)
    expect(noReload).toContain('b back')
    expect(noReload).not.toContain('r refresh')
    expect(noReload).toContain('Esc close')
    // Extremely long tokens are bounded before joining.
    const long = profileOverlayFooter(0, 40, 10, 200, true, ['x'.repeat(200)]).spans
    expectSafeRow({ spans: long, decor: 0 }, 200, 'footer-long-hint')
    expect(plain(long)).toContain('…')
  })

  it('clamps scroll offsets and viewport math for edge inputs', () => {
    expect(overlayMaxScroll(50, 10)).toBe(40)
    expect(overlayMaxScroll(5, 10)).toBe(0)
    expect(overlayMaxScroll(0, 10)).toBe(0)
    expect(overlayMaxScroll(10, 0)).toBe(9)
    expect(overlayMaxScroll(Number.NaN, Number.NaN)).toBe(0)
    expect(overlayMaxScroll(-5, 10)).toBe(0)
    expect(clampOverlayScroll(-10, 50, 10)).toBe(0)
    expect(clampOverlayScroll(99, 50, 10)).toBe(40)
    expect(clampOverlayScroll(12.9, 50, 10)).toBe(12)
    expect(clampOverlayScroll(Number.NaN, 50, 10)).toBe(0)
    expect(clampProfileOverlayScroll(99, 50, 10)).toBe(40)
    expect(profileOverlayMaxScroll(50, 10)).toBe(40)
  })

  it('resolves and renders tabs safely with clamping and sanitization', () => {
    const dirtyTab = tab('dirty', 'Dirty', [
      { spans: [{ text: '\u001b[31mRed\u001b[0m\u202e\nPlan', bold: true }], decor: 0 },
      { spans: [{ text: 'x'.repeat(200) }] },
    ])
    const specOne: ProfileOverlaySpec = { title: 'Overlay', tabs: [dirtyTab] }
    expect(profileOverlayTab(specOne, 0)?.id).toBe('dirty')
    expect(profileOverlayTab(specOne, 12)?.id).toBe('dirty')
    expect(profileOverlayTab(specOne, -1)?.id).toBe('dirty')
    expect(profileOverlayTab({ title: 'None', tabs: [] }, 0)).toBeUndefined()
    expect(profileOverlayTabIndex({ tabs: [] }, 4)).toBe(0)
    for (const width of [1, 4, 10, 40, 100]) {
      const lines = profileOverlayTabLines(specOne, 0, width)
      expect(lines).toHaveLength(2)
      for (const [index, line] of lines.entries()) {
        expectSafeRow(line, width, `tab@${width}#${index}`)
        const text = plain(line.spans)
        expect(text).not.toContain('\u001b')
        expect(text).not.toContain('\u202e')
      }
    }
    expect(profileOverlayTabLines(specOne, 0, 0)).toEqual([])
    expect(profileOverlayTabLines({ title: 'None', tabs: [] }, 0, 40)).toEqual([])
  })

  it('normalizes terminal keys into the generic profile overlay key descriptor', () => {
    expect(normalizeProfileOverlayKey('j', {})).toEqual({
      chunk: 'j', up: false, down: false, left: false, right: false,
      pageUp: false, pageDown: false, home: false, end: false,
      tab: false, shiftTab: false, enter: false, escape: false, backspace: false, delete: false,
      ctrl: false, meta: false, shift: false,
    })
    expect(normalizeProfileOverlayKey('\t', { tab: true, shift: true })).toMatchObject({
      chunk: '\t', tab: false, shiftTab: true, shift: true,
    })
    expect(normalizeProfileOverlayKey('', {
      upArrow: true, downArrow: true, leftArrow: true, rightArrow: true,
      pageUp: true, pageDown: true, home: true, end: true,
      return: true, escape: true, backspace: true, delete: true,
      ctrl: true, meta: true,
    })).toEqual({
      chunk: '', up: true, down: true, left: true, right: true,
      pageUp: true, pageDown: true, home: true, end: true,
      tab: false, shiftTab: false, enter: true, escape: true, backspace: true, delete: true,
      ctrl: true, meta: true, shift: false,
    })
    expect(normalizeProfileOverlayKey('x', { tab: true })).toMatchObject({
      tab: true, shiftTab: false, shift: false,
    })
  })

  it('clamps profile overlay auto-refresh intervals to 500..10_000 ms', () => {
    expect(clampProfileOverlayAutoRefreshMs(undefined)).toBeUndefined()
    expect(clampProfileOverlayAutoRefreshMs(null)).toBeUndefined()
    expect(clampProfileOverlayAutoRefreshMs(Number.NaN)).toBeUndefined()
    expect(clampProfileOverlayAutoRefreshMs(Number.POSITIVE_INFINITY)).toBeUndefined()
    expect(clampProfileOverlayAutoRefreshMs('1000')).toBeUndefined()
    expect(clampProfileOverlayAutoRefreshMs(-10)).toBe(500)
    expect(clampProfileOverlayAutoRefreshMs(0)).toBe(500)
    expect(clampProfileOverlayAutoRefreshMs(499)).toBe(500)
    expect(clampProfileOverlayAutoRefreshMs(500)).toBe(500)
    expect(clampProfileOverlayAutoRefreshMs(1500.9)).toBe(1500)
    expect(clampProfileOverlayAutoRefreshMs(10_000)).toBe(10_000)
    expect(clampProfileOverlayAutoRefreshMs(25_000)).toBe(10_000)
  })

  it('applies generic profile overlay key results to spec/tab/scroll and close', () => {
    const current = { spec, tabIndex: 1, scroll: 7 }
    const nextSpec: ProfileOverlaySpec = { ...spec, title: 'Next' }
    expect(applyProfileOverlayKeyResult(current, { handled: false }, { width: 80, viewportRows: 10 }))
      .toBeUndefined()
    expect(applyProfileOverlayKeyResult(current, { handled: true, close: true }, {
      width: 80, viewportRows: 10,
    })).toEqual({ kind: 'close' })
    // Switching tabs defaults to the top; a provided scroll is clamped into range.
    const switched = applyProfileOverlayKeyResult(current, { handled: true, tabIndex: 0 }, {
      width: 80, viewportRows: 10,
    })
    expect(switched).toMatchObject({ kind: 'update', tabIndex: 0, scroll: 0 })
    const scrolled = applyProfileOverlayKeyResult(current, { handled: true, scroll: 9999 }, {
      width: 80, viewportRows: 10,
    })
    expect(scrolled).toMatchObject({ kind: 'update', spec, tabIndex: 1, scroll: 0 })
    const explicit = applyProfileOverlayKeyResult(current, { handled: true, spec: nextSpec, tabIndex: 99 }, {
      width: 80, viewportRows: 10,
    })
    expect(explicit).toMatchObject({ kind: 'update', spec: nextSpec, tabIndex: 1, scroll: 0 })
    // No-op handled result preserves/clamps the existing tab and scroll.
    const kept = applyProfileOverlayKeyResult(current, { handled: true }, { width: 80, viewportRows: 10 })
    expect(kept).toMatchObject({ kind: 'update', spec, tabIndex: 1, scroll: 0 })
    const tall: ProfileOverlayTab = {
      id: 'tall', label: 'Tall',
      render: () => Array.from({ length: 30 }, () => ({ spans: [{ text: 'row' }] })),
    }
    const tallSpec: ProfileOverlaySpec = { title: 'Tall', tabs: [tall] }
    expect(applyProfileOverlayKeyResult({ spec: tallSpec, tabIndex: 0, scroll: 0 }, {
      handled: true, scroll: 25,
    }, { width: 80, viewportRows: 10 })).toMatchObject({ kind: 'update', scroll: 20 })
    expect(applyProfileOverlayKeyResult({ spec: tallSpec, tabIndex: 0, scroll: 15 }, {
      handled: true, spec: { ...tallSpec, title: 'Tall 2' },
    }, { width: 80, viewportRows: 10 })).toMatchObject({ kind: 'update', scroll: 15 })
  })
})
