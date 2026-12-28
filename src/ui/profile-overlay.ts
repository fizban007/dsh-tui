/**
 * Pure chrome and scroll helpers for the generic profile overlay (`ProfileOverlaySpec`).
 *
 * Mirrors the `/diff` overlay's chrome: one header row with the title and tab indicators,
 * one footer row with the key hints and visible line range, and clamped scroll helpers.
 * Every row is sanitized and width-clamped to one terminal row with no embedded newline;
 * the module knows nothing about any profile or particular overlay content.
 */
import type {
  ProfileOverlayKey, ProfileOverlayKeyResult, ProfileOverlaySpec, ProfileOverlayTab,
} from '../profiles/types.js'
import {
  cellWidth, fitText, mergeSpans, sanitizeRow, sanitizeTerminalText,
  type RenderedLine, type Span,
} from './text.js'

/** Normalize a width to whole cells (a non-finite width falls back to a safe narrow value). */
function overlayWidth(width: number): number {
  const cells = Number.isFinite(width) ? Math.floor(width) : 8
  return Math.max(0, cells)
}

function sanitizeLine(value: unknown): string {
  return sanitizeTerminalText(String(value ?? '')).replace(/\s+/g, ' ').trim()
}

/** Raw key flags supplied by the terminal input layer, normalized for profiles. */
export interface ProfileOverlayRawKey {
  upArrow?: boolean
  downArrow?: boolean
  leftArrow?: boolean
  rightArrow?: boolean
  pageUp?: boolean
  pageDown?: boolean
  home?: boolean
  end?: boolean
  tab?: boolean
  return?: boolean
  escape?: boolean
  backspace?: boolean
  delete?: boolean
  ctrl?: boolean
  meta?: boolean
  shift?: boolean
}

/** Normalize an Ink key event into the stable descriptor profiles receive. */
export function normalizeProfileOverlayKey(
  chunk: string,
  raw: ProfileOverlayRawKey = {},
): ProfileOverlayKey {
  const text = typeof chunk === 'string' ? chunk : ''
  const tabKey = raw.tab === true
  const shift = raw.shift === true
  return {
    chunk: text,
    up: raw.upArrow === true,
    down: raw.downArrow === true,
    left: raw.leftArrow === true,
    right: raw.rightArrow === true,
    pageUp: raw.pageUp === true,
    pageDown: raw.pageDown === true,
    home: raw.home === true,
    end: raw.end === true,
    tab: tabKey && !shift,
    shiftTab: tabKey && shift,
    enter: raw.return === true,
    escape: raw.escape === true,
    backspace: raw.backspace === true,
    delete: raw.delete === true,
    ctrl: raw.ctrl === true,
    meta: raw.meta === true,
    shift,
  }
}

/** Clamp `autoRefreshMs` into the core's safe 500..10_000 ms band. */
export function clampProfileOverlayAutoRefreshMs(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined
  return Math.max(500, Math.min(10_000, Math.floor(value)))
}

/** Pure transition produced by a profile overlay key result. */
export type ProfileOverlayKeyOutcome =
  | { kind: 'close' }
  | { kind: 'update'; spec: ProfileOverlaySpec; tabIndex: number; scroll: number }

/**
 * Apply one handled profile overlay key result to the current spec/tab/scroll. An
 * unhandled result returns undefined so the caller can fall through to core navigation.
 */
export function applyProfileOverlayKeyResult(
  current: { spec: ProfileOverlaySpec; tabIndex: number; scroll: number },
  result: ProfileOverlayKeyResult,
  metrics: { width: number; viewportRows: number },
): ProfileOverlayKeyOutcome | undefined {
  if (!result.handled) return undefined
  if (result.close === true) return { kind: 'close' }
  const spec = result.spec ?? current.spec
  const currentTab = profileOverlayTabIndex(current.spec, current.tabIndex)
  const nextTab = profileOverlayTabIndex(spec, result.tabIndex ?? currentTab)
  const lines = profileOverlayTabLines(spec, nextTab, metrics.width)
  const viewport = Number.isFinite(metrics.viewportRows)
    ? Math.max(1, Math.floor(metrics.viewportRows))
    : Math.max(1, lines.length)
  const tabChanged = result.tabIndex !== undefined && nextTab !== currentTab
  const requestedScroll = result.scroll !== undefined
    ? result.scroll
    : tabChanged ? 0 : current.scroll
  return {
    kind: 'update',
    spec,
    tabIndex: nextTab,
    scroll: clampOverlayScroll(requestedScroll, lines.length, viewport),
  }
}

/**
 * Clamp styled spans to strictly `width` terminal cells on one row: each span is
 * sanitized, clipped with an ellipsis via `fitText`, and the final row is passed through
 * `sanitizeRow` so the single-line/width invariant holds for any content.
 */
function clampSpans(spans: readonly Span[], width: number): Span[] {
  const limit = overlayWidth(width)
  if (limit <= 0) return []
  const out: Span[] = []
  let used = 0
  for (const span of spans) {
    const clean = sanitizeTerminalText(span.text).replace(/[\r\n]/g, ' ')
    if (clean.length === 0) continue
    const room = limit - used
    if (room <= 0) break
    const cells = cellWidth(clean)
    if (cells <= room) {
      out.push({ ...span, text: clean })
      used += cells
      continue
    }
    out.push({ ...span, text: fitText(clean, room) })
    break
  }
  return mergeSpans(out)
}

function safeRow(spans: Span[], width: number, decor = 1): RenderedLine {
  const limit = overlayWidth(width)
  if (limit <= 0) return { spans: [], decor: 0 }
  const row: RenderedLine = { spans: clampSpans(spans, limit), decor: Math.min(decor, limit) }
  return sanitizeRow(row, limit)
}

/** Largest valid top row for a body of `totalLines` in a viewport of `viewportHeight`. */
export function overlayMaxScroll(totalLines: number, viewportHeight: number): number {
  const total = Math.max(0, Math.floor(Number.isFinite(totalLines) ? totalLines : 0))
  const viewport = Math.max(1, Math.floor(Number.isFinite(viewportHeight) ? viewportHeight : 1))
  return Math.max(0, total - viewport)
}

/** Clamp a scroll offset into `[0, max scroll]` for the given content/viewport. */
export function clampOverlayScroll(scrollTop: number, totalLines: number, viewportHeight: number): number {
  const max = overlayMaxScroll(totalLines, viewportHeight)
  const top = Math.floor(Number.isFinite(scrollTop) ? scrollTop : 0)
  return Math.max(0, Math.min(max, top))
}

/** Aliases with an explicit profile-overlay name for callers that prefer them. */
export const clampProfileOverlayScroll = clampOverlayScroll
export const profileOverlayMaxScroll = overlayMaxScroll

/** Resolve a tab index into the spec's tab range (0 when there are no tabs). */
export function profileOverlayTabIndex(
  spec: Pick<ProfileOverlaySpec, 'tabs'>,
  tabIndex: number,
): number {
  const count = spec.tabs.length
  if (count === 0) return 0
  const index = Number.isFinite(tabIndex) ? Math.floor(tabIndex) : 0
  return Math.max(0, Math.min(count - 1, index))
}

/** Select a tab by index, clamping out-of-range indexes to the first/last tab. */
export function profileOverlayTab(
  spec: Pick<ProfileOverlaySpec, 'tabs'>,
  tabIndex: number,
): ProfileOverlayTab | undefined {
  if (spec.tabs.length === 0) return undefined
  return spec.tabs[profileOverlayTabIndex(spec, tabIndex)]
}

/** Render one tab body with each row sanitized/clamped to `width` (single-line invariant). */
export function profileOverlayTabLines(
  spec: Pick<ProfileOverlaySpec, 'tabs'>,
  tabIndex: number,
  width: number,
): RenderedLine[] {
  const limit = overlayWidth(width)
  if (limit <= 0) return []
  const tab = profileOverlayTab(spec, tabIndex)
  if (tab === undefined) return []
  return tab.render(limit).map(line => sanitizeRow(line, limit))
}

/**
 * The overlay's top row: ` <title> · [Tab1] Tab2`, right-aligned when it fits and
 * width-clamped otherwise; exactly one sanitized single-line row.
 */
export function profileOverlayHeader(
  spec: Pick<ProfileOverlaySpec, 'title' | 'tabs'>,
  tabIndex: number,
  width: number,
): RenderedLine {
  const w = overlayWidth(width)
  if (w <= 0) return { spans: [], decor: 0 }
  const title = sanitizeLine(spec.title) || 'Overlay'
  const active = profileOverlayTabIndex(spec, tabIndex)
  const left: Span[] = [
    { text: ' ' },
    { text: title, color: 'accent', bold: true },
  ]
  const right: Span[] = []
  if (spec.tabs.length > 0) left.push({ text: ' · ', dim: true })
  spec.tabs.forEach((tab, index) => {
    if (index > 0) right.push({ text: ' ' })
    const label = sanitizeLine(tab.label) || `Tab ${index + 1}`
    right.push(index === active
      ? { text: `[${label}]`, color: 'accent', bold: true }
      : { text: label, dim: true })
  })
  if (right.length === 0) return safeRow(left, w)
  return safeRow([...left, ...right], w)
}

/**
 * The overlay's bottom row: scroll/page/tab/reload/close hints and the visible line range
 * (`L1-30/120`), clamped strictly to `width`. `canReload` false omits the `r refresh` hint
 * for overlays whose spec carries no reload callback.
 */
function overlayHintTokens(hints: readonly unknown[] | undefined): string[] {
  if (!Array.isArray(hints)) return []
  const out: string[] = []
  for (const raw of hints) {
    const clean = sanitizeLine(raw)
    if (clean.length === 0) continue
    out.push(clean.length > 48 ? fitText(clean, 48) : clean)
    if (out.length >= 8) break
  }
  return out
}

export function profileOverlayFooter(
  scrollTop: number,
  totalLines: number,
  viewportHeight: number,
  width: number,
  canReload = true,
  footerHints: readonly string[] = [],
): RenderedLine {
  const w = overlayWidth(width)
  if (w <= 0) return { spans: [], decor: 0 }
  const total = Math.max(0, Math.floor(Number.isFinite(totalLines) ? totalLines : 0))
  const viewport = Math.max(1, Math.floor(Number.isFinite(viewportHeight) ? viewportHeight : 1))
  const top = clampOverlayScroll(scrollTop, total, viewport)
  const first = total === 0 ? 0 : top + 1
  const last = total === 0 ? 0 : Math.min(total, top + viewport)
  const position = `L${first}-${last}/${total}`
  const extraHints = overlayHintTokens(footerHints)
  const reloadHints = canReload ? ['r refresh'] : []
  const fullHints = ['↑↓/jk scroll', 'PgUp/PgDn page', 'Tab switch', ...reloadHints, ...extraHints, 'Esc close']
  const compactCandidates = extraHints.length > 0
    ? [
        fullHints,
        [...extraHints, ...reloadHints, 'Esc close'],
        [...extraHints.slice(0, Math.max(1, Math.ceil(extraHints.length / 2))), 'Esc close'],
        [...extraHints.slice(0, 1), 'Esc close'],
        ['Esc close'],
      ]
    : [
        fullHints,
        ['Tab switch', ...reloadHints, 'Esc close'],
        [...reloadHints, 'Esc close'],
        ['Esc close'],
      ]
  const fits = (hint: string): boolean => cellWidth(hint) + 1 + 1 + cellWidth(position) <= w
  const hint = compactCandidates.map(candidate => candidate.join(' · ')).find(fits) ?? 'Esc close'
  const left: Span[] = [{ text: ` ${hint}`, dim: true }]
  const right: Span[] = [{ text: position, color: 'accent', bold: true }]
  const leftWidth = cellWidth(hint) + 1
  const rightWidth = cellWidth(position)
  if (leftWidth + 1 + rightWidth <= w) {
    return safeRow([...left, { text: ' '.repeat(w - leftWidth - rightWidth) }, ...right], w)
  }
  // At narrow widths the range stays visible in front of the truncated hint.
  return safeRow([...right, { text: ' ' }, ...left], w)
}

/** Return the visible slice of one overlay tab for a scroll offset and viewport height. */
export function profileOverlayBody(
  spec: Pick<ProfileOverlaySpec, 'tabs'>,
  tabIndex: number,
  width: number,
  scrollTop = 0,
  viewportHeight = Number.POSITIVE_INFINITY,
): RenderedLine[] {
  const lines = profileOverlayTabLines(spec, tabIndex, width)
  const viewport = Number.isFinite(viewportHeight) ? Math.max(1, Math.floor(viewportHeight)) : lines.length
  const top = clampOverlayScroll(scrollTop, lines.length, viewport)
  return lines.slice(top, top + viewport)
}
