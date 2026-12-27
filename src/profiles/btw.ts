/**
 * Shared `/btw` side-question helpers for profiles (`dst` and `flare`): card rendering,
 * activity status, cancellation state machine, and Markdown export.
 *
 * Lives under `src/profiles/` so `src/core/` and `src/ui/` remain strictly profile-agnostic.
 */
import { markdownFence } from '../core/export.js'
import type { Item, SessionState } from '../core/session.js'
import { markdownLines } from '../ui/markdown.js'
import {
  cellWidth, clampRow, duration, fitText, mergeSpans, plain, wrapParagraphs,
  type ClickTarget, type FoldOverrides, type RenderedLine, type Span,
} from '../ui/text.js'
import { railOf, type TurnRail } from '../ui/theme.js'
import type { ActivityStatus, ProfileNotificationHost } from './types.js'

export type BtwItem = Extract<Item, { kind: 'btw' }>

/** Round counters are bookkeeping, not activity: skip them in the card's live step roll. */
const ROUND_STEP = /^round \d+$/

/**
 * The `/btw` card's frame: indented so a side answer reads apart from the main transcript.
 * Its leading margin comes from the active turn rail (`rail.cardLead(inTurn)`): the rail's
 * ` │  ` inside an agent turn keeps the turn's vertical flow unbroken, and the rail's
 * idle margin when no turn is open. Every frame glyph and leading column is decoration
 * (`decor`), so drag-select copies the card's text alone.
 */
const BTW_TAG = '▾ ◇ btw · '
const BTW_TAG_BARE = '▾ ◇ btw'

/** How many live steps / shell lines a running `/btw` card shows. */
const BTW_ROLL_ROWS = 3

/** The newest running or cancelling `/btw` card in the session, if any. */
export function runningBtw(state: SessionState): BtwItem | undefined {
  return [...state.items].reverse().find(
    (item): item is BtwItem => item.kind === 'btw' && (item.status === 'running' || item.status === 'cancelling'),
  )
}

/** Whether a `/btw` card is still live (kept out of `<Static>` in inline mode). */
export function isLiveBtwItem(item: Item): boolean {
  return item.kind === 'btw' && (item.status === 'running' || item.status === 'cancelling')
}

/** Activity-line status while a `/btw` card is running with no main turn active. */
export function btwActivityStatus(state: SessionState, nowMs: number): ActivityStatus | undefined {
  if (state.inFlight || state.status === 'running') return undefined
  const btw = runningBtw(state)
  if (btw === undefined) return undefined
  const last = btw.steps[btw.steps.length - 1]
  return {
    doing: last === undefined ? 'btw' : `btw · ${last}`,
    parts: [
      duration(Math.max(0, (nowMs - btw.startedAt) / 1000)),
      btw.status === 'cancelling' ? 'cancelling' : 'esc to cancel',
    ],
  }
}

/** Sub-second-friendly duration for exported Markdown (`240ms`, `4.2s`, `2m 05s`). */
function exportDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return '0s'
  if (ms < 1000) return `${Math.round(ms)}ms`
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`
  return duration(ms / 1000)
}

/** A fenced Markdown block around `text`, with a fence longer than anything inside it. */
function fencedMarkdown(text: string, language = 'text'): string {
  const body = text.endsWith('\n') ? text.slice(0, -1) : text
  const fence = markdownFence(body)
  return `${fence}${language}\n${body}\n${fence}`
}

/**
 * Settle a `/btw` card whose bridge request rejected — the run's real end.
 *
 * A card still in `cancelling` must not stay there: the run it was cancelling has just
 * ended, so the cancel RPC answers `{ cancelled: 0 }`, which moves a `cancelling` card
 * back to `running` — a card stuck running with no request behind it. The rejection
 * therefore settles the card here: `cancelled` when the rejection is the cancel notice
 * (`btw cancelled`), `error` for any other failure. A card that already settled
 * (`cancelled`, `done`, `error`) is returned unchanged.
 */
export function settleRejectedBtw(
  item: BtwItem,
  message: string,
  durationMs: number,
  errorPrefix = 'btw failed',
): BtwItem {
  if (item.status === 'cancelled' || item.status === 'done' || item.status === 'error') return item
  if (/^btw cancelled$/i.test(message.trim())) {
    return { ...item, status: 'cancelled', durationMs }
  }
  return { ...item, status: 'error', output: `${errorPrefix}: ${message}`, durationMs }
}

/** Profile-specific parameters for {@link askBtwWith}. */
export interface AskBtwWithOptions {
  /** Bridge RPC method for the side question (`dst/btw` or `flare/btw`). */
  method: string
  /** Warning shown when the bridge does not advertise {@link method}. */
  missingCapabilityNotice: string
  /** Prefix of a rejected request's card output (default `btw failed`). */
  errorPrefix?: string
  /**
   * Optional output parser/status mapper for a profile whose answer envelope can report
   * failure (Flare's `scout` worker result); defaults to `done` for every output.
   */
  outputStatus?: (output: string) => 'done' | 'error'
}

/**
 * Shared `/btw` request lifecycle for both profiles: validate the question and bridge
 * capability, append the running card, await the profile's RPC method, and settle the card
 * on success or rejection. The card id is the request's `callId` so live progress streams
 * address it, and a card already `cancelled` keeps its state over a late answer.
 */
export async function askBtwWith(
  host: ProfileNotificationHost,
  question: string,
  options: AskBtwWithOptions,
): Promise<void> {
  const clean = question.trim()
  if (clean.length === 0) {
    host.addNotice('Usage: /btw <question>', 'dim')
    return
  }
  if (!host.state.bridgeMethods.includes(options.method)) {
    host.addNotice(options.missingCapabilityNotice, 'warn')
    return
  }
  const sessionId = host.state.sessionId
  const itemId = host.nextItemId()
  const btwId = `btw-${itemId}`
  const startedAt = Date.now()
  host.append({ id: itemId, kind: 'btw', btwId, question: clean, status: 'running', steps: [], startedAt })
  try {
    const result = await host.request(options.method, {
      sessionId, question: clean, callId: btwId,
    }) as { output?: unknown }
    if (host.state.sessionId !== sessionId) return
    const output = typeof result?.output === 'string' ? result.output : ''
    const status = options.outputStatus?.(output) ?? 'done'
    const durationMs = Math.max(0, Date.now() - startedAt)
    // A card that is still `cancelling` takes the answer: the worker finished before the
    // bridge could stop it, so the completion wins the race.
    host.set({
      items: host.state.items.map(item => item.id === itemId && item.kind === 'btw'
        ? (item.status === 'cancelled' ? item : { ...item, status, output, durationMs })
        : item),
    })
  } catch (error) {
    if (host.state.sessionId !== sessionId) return
    const message = error instanceof Error ? error.message : String(error)
    const durationMs = Math.max(0, Date.now() - startedAt)
    // The rejection is the run's real end: `btw cancelled` settles the card as `cancelled`
    // and any other failure as `error`, even while a cancel is in flight (`cancelling`). A
    // card left cancelling would be moved back to `running` by the cancel RPC's
    // `{ cancelled: 0 }`, and stay running with no request behind it.
    host.set({
      items: host.state.items.map(item => item.id === itemId && item.kind === 'btw'
        ? settleRejectedBtw(item, message, durationMs, options.errorPrefix)
        : item),
    })
  }
}

/** Markdown-significant characters a question could use to style or structure the line. */
const QUESTION_MARKDOWN_SPECIAL = /[\\`*_[\]<>#|~]/g

/**
 * A `/btw` question as one safe Markdown line: whitespace runs (newlines included) collapse
 * to single spaces, so a question containing `\n\n## Heading` or a code fence can never
 * start a heading or open a fence of its own, and the characters that would still style
 * the line are backslash-escaped.
 */
function questionMarkdown(text: string): string {
  const oneLine = String(text ?? '').replace(/\s+/g, ' ').trim()
  if (oneLine.length === 0) return ''
  return oneLine.replace(QUESTION_MARKDOWN_SPECIAL, '\\$&')
}

/** A `/btw` side-question card as a Markdown section for `/export`. */
export function btwCardMarkdown(item: BtwItem): string {
  const parts: string[] = ['### Side question (`/btw`)']
  parts.push(`**Question:** ${questionMarkdown(item.question)}`)
  const statusBits: string[] = [item.status]
  if (item.durationMs !== undefined) statusBits.push(exportDuration(item.durationMs))
  parts.push(`**Status:** ${statusBits.join(' · ')}`)
  const output = item.output ?? ''
  if (output.trim().length > 0) parts.push(fencedMarkdown(output))
  return parts.join('\n\n')
}

/**
 * Cancel running `/btw` cards through `cancelMethod` (`flare/btw-cancel` or `dst/btw-cancel`).
 * Returns true when at least one card was actually cancelled. Cards move to `cancelling`
 * while the RPC is in flight so a completion that wins the race still lands its answer.
 */
export async function cancelBtwWith(
  host: ProfileNotificationHost,
  cancelMethod: string,
  missingCapabilityNotice: string,
): Promise<boolean> {
  const running = host.state.items.filter((item): item is BtwItem => item.kind === 'btw' && item.status === 'running')
  if (running.length === 0) return false
  if (!host.state.bridgeMethods.includes(cancelMethod)) {
    host.addNotice(missingCapabilityNotice, 'warn')
    return false
  }
  const sessionId = host.state.sessionId
  const ids = new Set(running.map(item => item.btwId))
  const setStatus = (from: 'running' | 'cancelling', to: 'running' | 'cancelling' | 'cancelled'): number => {
    const now = Date.now()
    let changed = 0
    host.set({
      items: host.state.items.map(item => {
        if (item.kind !== 'btw' || !ids.has(item.btwId) || item.status !== from) return item
        changed += 1
        return to === 'cancelled'
          ? { ...item, status: 'cancelled', durationMs: Math.max(0, now - item.startedAt) }
          : { ...item, status: to }
      }),
    })
    return changed
  }
  setStatus('running', 'cancelling')
  /** The card and any notice belong to the session that asked: a switch detaches them. */
  const stillCurrentSession = (): boolean => host.state.sessionId === sessionId
  let cancelled = 0
  try {
    const result = await host.request(cancelMethod, { sessionId }) as { cancelled?: unknown }
    // The session can change while the cancel RPC is in flight: its items and notices now
    // describe another session, so nothing below may touch them.
    if (!stillCurrentSession()) return false
    cancelled = typeof result?.cancelled === 'number' && Number.isFinite(result.cancelled)
      ? Math.max(0, Math.trunc(result.cancelled))
      : 0
  } catch (error) {
    if (!stillCurrentSession()) return false
    setStatus('cancelling', 'running')
    host.addNotice(`btw cancel failed: ${error instanceof Error ? error.message : String(error)}`, 'err')
    return false
  }
  if (!stillCurrentSession()) return false
  if (cancelled === 0) {
    setStatus('cancelling', 'running')
    host.addNotice('btw cancel: nothing was running', 'dim')
    return false
  }
  return setStatus('cancelling', 'cancelled') > 0
}

export interface BtwCardRenderOptions {
  folds?: FoldOverrides
  expanded?: boolean
  inTurn?: boolean
  /**
   * Optional profile-specific settled body renderer (e.g. Flare's parsed worker envelope
   * with foldable pins). Returning `undefined` falls back to plain Markdown/error text.
   */
  renderSettledBody?: (args: {
    item: BtwItem
    output: string
    width: number
    gutter: string
    failed: boolean
    folds?: FoldOverrides
    expanded: boolean
  }) => RenderedLine[] | undefined
  /** Whether plain settled output should be rendered as Markdown (default true). */
  markdownBody?: boolean
  /** The turn rail whose outer margin frames the card (default: the FreeHand rail). */
  rail?: TurnRail
}

/** One `/btw` card: framed question header, live steps or answer body, and a status footer. */
export function renderBtwCard(
  item: BtwItem,
  width: number,
  options: BtwCardRenderOptions = {},
): RenderedLine[] {
  const { folds, expanded = false, inTurn = false, renderSettledBody, markdownBody = true } = options
  // The card's outer margin is the active turn rail's: the same column every other row
  // hangs off, so the card never drifts when a theme swaps the spine.
  const lead = railOf(options).cardLead(inTurn)
  const btwGutter = `${lead}│  `
  const btwTop = `${lead}╭─ `
  const btwCont = `${lead}│    `
  const btwClose = `${lead}╰─ `
  const btwSpacer = `${lead}│`
  const btwFold = `${lead}─ `
  const out: RenderedLine[] = []
  const gutterWidth = cellWidth(btwGutter)
  const failed = item.status === 'error'
  const cardKey = `btw-card:${item.btwId}`
  const cardOpen = folds?.tools?.get(cardKey) ?? true
  const cardTarget: ClickTarget = { kind: 'tool', key: cardKey, expanded: cardOpen }
  const question = item.question.trim()
  const elapsed = item.durationMs === undefined ? '' : ` · ${(item.durationMs / 1000).toFixed(1)}s`
  const statusSpans = (): Span[] => {
    if (item.status === 'running') return [{ text: 'running', color: 'accent' }]
    if (item.status === 'cancelling') return [{ text: 'cancelling', dim: true }]
    if (item.status === 'cancelled') return [{ text: `cancelled${elapsed}`, dim: true }]
    if (failed) return [{ text: `failed${elapsed}`, color: 'err' }]
    return [
      { text: '✓ ', color: 'ok' },
      { text: 'done', color: 'ok' },
      ...(elapsed.length === 0 ? [] : [{ text: elapsed, dim: true }]),
    ]
  }
  const clipSpans = (spans: Span[], limit: number): Span[] => {
    const clipped: Span[] = []
    let used = 0
    for (const span of spans) {
      let text = ''
      for (const ch of span.text) {
        const cells = cellWidth(ch)
        if (used + cells > limit) break
        text += ch
        used += cells
      }
      if (text.length > 0) clipped.push({ ...span, text })
    }
    return clipped
  }

  /**
   * Merge a row's spans and guarantee one screen row no wider than `width`.
   *
   * `clampRow` keeps span styling when it has to rebuild the row, but its own floor is four
   * cells: below that it can still overshoot, so the exact width is re-applied. A narrow
   * terminal therefore truncates a card rather than letting a row wrap over its neighbour.
   */
  const clampToWidth = (spans: Span[]): Span[] => {
    const merged = mergeSpans(spans)
    const clamped = clampRow(merged, width)
    return cellWidth(plain(clamped)) <= width ? clamped : [{ text: fitText(plain(merged), Math.max(0, width)) }]
  }
  /** Append one card row: clamped to the terminal width, with its decoration clamped too. */
  const pushRow = (spans: Span[], decor: number, opts: { click?: ClickTarget; softWrap?: boolean } = {}): void => {
    out.push({
      spans: clampToWidth(spans),
      decor: Math.max(0, Math.min(decor, width)),
      ...(opts.click === undefined ? {} : { click: opts.click }),
      ...(opts.softWrap === true ? { softWrap: true } : {}),
    })
  }

  if (!cardOpen) {
    const tagSpans: Span[] = [{ text: btwFold, color: 'rule' }, { text: '▸ ', color: 'accent' }, { text: '◇ btw', color: 'accent', bold: true }]
    const status = statusSpans()
    const frameWidth = cellWidth(plain(tagSpans)) + 3 + cellWidth(plain(status))
    const questionRoom = width - frameWidth - 3
    const spans: Span[] = [...tagSpans]
    if (question.length > 0 && questionRoom > 1) {
      spans.push({ text: ' · ', color: 'rule' }, { text: fitText(question, questionRoom), bold: true })
    }
    spans.push({ text: ' · ', color: 'rule' }, ...status)
    const clipped = clipSpans(mergeSpans(spans), width)
    return [{
      spans: cellWidth(plain(clipped)) <= width ? clipped : clampToWidth(clipped),
      decor: Math.max(0, Math.min(cellWidth(btwFold), width)),
      click: cardTarget,
    }]
  }

  const pushBody = (body: Span[]): void => {
    for (const row of wrapParagraphs(body, Math.max(4, width - gutterWidth))) {
      pushRow([{ text: btwGutter, color: 'rule' }, ...row.spans], gutterWidth, { softWrap: row.softWrap === true })
    }
  }
  const pushFrame = (spans: Span[], decor: number, opts: { click?: ClickTarget; softWrap?: boolean } = {}): void => {
    pushRow(spans, decor, opts)
  }

  const hasQuestion = question.length > 0
  const tag = hasQuestion ? BTW_TAG : BTW_TAG_BARE
  const headRoom = Math.max(4, width - cellWidth(btwTop) - cellWidth(tag))
  wrapParagraphs([{ text: item.question, bold: true }], headRoom).forEach((row, index) => {
    if (index === 0) {
      pushFrame([{ text: btwTop, color: 'rule' }, { text: tag, color: 'accent', bold: true }, ...row.spans], cellWidth(btwTop), { click: cardTarget })
    } else {
      pushFrame([{ text: btwCont, color: 'rule' }, ...row.spans], cellWidth(btwCont), { click: cardTarget, softWrap: row.softWrap === true })
    }
  })

  const emitFooter = (): void => {
    if (item.status === 'running') {
      pushFrame([{ text: btwClose, color: 'rule' }, ...statusSpans(), { text: ' · esc to cancel', dim: true }], cellWidth(btwClose), { click: cardTarget })
    } else {
      pushFrame([{ text: btwClose, color: 'rule' }, ...statusSpans()], cellWidth(btwClose), { click: cardTarget })
    }
  }

  if (item.status === 'running' || item.status === 'cancelling') {
    const steps = item.steps.filter(step => !ROUND_STEP.test(step)).slice(-BTW_ROLL_ROWS)
    for (const step of steps) pushBody([{ text: `↳ ${step}` }])
    for (const line of (item.shellOutput ?? []).slice(-BTW_ROLL_ROWS)) pushBody([{ text: `$ ${line}`, color: 'code' }])
    emitFooter()
    return out
  }

  const output = (item.output ?? '').replace(/\n+$/, '')
  const custom = output.length > 0
    ? renderSettledBody?.({ item, output, width, gutter: btwGutter, failed, folds, expanded })
    : undefined
  if (custom !== undefined || output.length > 0) {
    pushRow([{ text: btwSpacer, color: 'rule' }], cellWidth(btwSpacer))
  }
  if (custom !== undefined) {
    // A profile renderer clamps its own rows already; the card re-clamps so a custom body can
    // never widen the card past the terminal either.
    for (const row of custom) {
      out.push({
        ...row,
        spans: clampToWidth(row.spans),
        ...(row.decor === undefined ? {} : { decor: Math.max(0, Math.min(row.decor, width)) }),
      })
    }
  } else if (output.length > 0) {
    if (markdownBody && !failed) {
      const bodyWidth = Math.max(4, width - gutterWidth)
      for (const line of markdownLines(output, bodyWidth)) {
        pushRow([{ text: btwGutter, color: 'rule' }, ...line.spans], gutterWidth, { softWrap: line.softWrap === true })
      }
    } else {
      pushBody([{ text: output, ...(failed ? { color: 'err' } : {}) }])
    }
  }
  emitFooter()
  return out
}
