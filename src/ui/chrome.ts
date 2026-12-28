/** Input-area chrome after Microsoft FreeHand (MIT) (`freehand/tui.py`: _activity, _footer, _menu, _help, picker_body). */
import { commandAvailable, commandGroups, menuMatches, type CommandSpec } from '../core/commands.js'
import type { FileCandidate } from '../core/files.js'
import {
  cellWidth, clampRow, duration, fitText, kfmt, mergeSpans, padText, plain, reasoningTitle, sanitizeTerminalText, wrapParagraphs, wrapSpans,
  type RenderedLine, type Span,
} from './text.js'
import {
  BREATH, DOT, FREEHAND_RAIL, isDark, isHexColor, shimmerColors, tint,
  type DensityStyle, type FooterStyle, type Palette, type TurnRail,
} from './theme.js'
import type { Item, PendingApproval, SessionState } from '../core/session.js'
import type { ProfileExtension } from '../profiles/types.js'

/**
 * The extension a render falls back to when neither the caller nor the session named
 * one (see `src/ui/lines.ts`): the chrome never resolves a profile by name, so it does
 * not import the profile registry.
 */
const EMPTY_PROFILE: ProfileExtension = { id: 'core' }

// The profile seam declares its own activity-line shape (`ActivityStatus`); re-exported
// here so core callers keep importing it from the chrome module they already use.
export type { ActivityStatus } from '../profiles/types.js'

/** The core shortcut grid. A profile may replace entries (`shortcutOverrides`) or add rows. */
export const SHORTCUTS: Array<[string, string]> = [
  ['/', 'commands'], ['@', 'mention a file (@! hidden, @file:10-50)'], ['!', 'shell command'],
  ['enter', 'send'], ['alt+enter', 'new line'], ['tab', 'queue while busy'], ['shift+tab', 'cycle permission'], ['↑ ↓', 'history'], ['ctrl+r', 'search history'],
  ['ctrl+g', 'edit in $EDITOR'], ['alt+p', 'switch model'],
  ['esc', 'stop the model'], ['esc esc', 'rewind, or clear'], ['ctrl+o', 'command output'],
  ['ctrl+t', 'toggle thinking'],
  ['ctrl+v alt+v', 'attach clipboard image'],
  ['paste/drop', 'local image path attaches as [Image #N]'],
  ['@image', 'attach an image file'],
  ['pgup pgdn', 'scroll'], ['ctrl+f', 'search'],
  ['alt+↑ ↓', 'your messages'], ['ctrl+l', 'redraw'],
  ['ctrl+w', 'delete word'], ['ctrl+z', 'undo draft'], ['alt+← →', 'word jump'], ['alt+s', 'stash/restore draft'],
  ['ctrl+d', 'quit'],
]

/**
 * The shortcut grid for one profile: the core entries with the profile's replacements
 * applied by key label (`shortcutOverrides`), then any extra rows it adds.
 */
export function profileShortcuts(
  overrides?: Readonly<Record<string, string>>,
  extra?: ReadonlyArray<[string, string]>,
): Array<[string, string]> {
  return [
    ...SHORTCUTS.map(([key, what]): [string, string] => [key, overrides?.[key] ?? what]),
    ...(extra === undefined ? [] : extra.map(([key, what]): [string, string] => [key, what])),
  ]
}

export const PICKER_ROWS = 10
export const PICKER_SHORT = 6
export const PICKER_LABEL = 36
export const MENU_ROWS = 8

/**
 * The slice of `heights` that fits in `maxRows`, grown outward from `focusIndex` and
 * always including it: short terminals and stacked rows must never scroll the selected
 * row off the screen. Rows are added one at a time to whichever side has used fewer
 * rows (ties alternate), `gap` blank rows between neighbours counting toward the budget,
 * and a focused row that alone exceeds `maxRows` is still shown, alone.
 */
export function listWindow(
  heights: readonly number[],
  focusIndex: number,
  maxRows: number,
  gap = 0,
): { start: number; end: number } {
  const count = heights.length
  if (count === 0) return { start: 0, end: 0 }
  const focus = Math.max(0, Math.min(count - 1, Math.floor(focusIndex)))
  const budget = Math.max(1, Math.floor(maxRows))
  const spacing = Math.max(0, Math.floor(gap))
  const heightAt = (index: number): number => Math.max(1, heights[index] ?? 1)
  let start = focus
  let end = focus + 1
  let used = heightAt(focus)
  if (used >= budget) return { start, end }
  let aboveRows = 0
  let belowRows = 0
  let preferAbove = true
  for (;;) {
    const canAbove = start > 0
    const canBelow = end < count
    if (!canAbove && !canBelow) break
    const ordered: boolean[] = canAbove && canBelow
      ? (() => {
          const primary = aboveRows < belowRows ? true : belowRows < aboveRows ? false : preferAbove
          return [primary, !primary]
        })()
      : [canAbove]
    let grew = false
    for (const above of ordered) {
      const index = above ? start - 1 : end
      const height = heightAt(index)
      if (used + height + spacing > budget) continue
      used += height + spacing
      if (above) {
        start = index
        aboveRows += height
      } else {
        end = index + 1
        belowRows += height
      }
      preferAbove = !above
      grew = true
      break
    }
    if (!grew) break
  }
  return { start, end }
}

/** Rows the queued-follow-up strip shows before it summarises the rest. */
export const QUEUED_PROMPT_ROWS = 3

/** The strip's row marker, in `accent`/`dim`, and the trailing edit hint. */
const QUEUED_MARKER = '  ↳ Queued ('
const QUEUED_EDIT_HINT = ' · ↑ to edit'
/** Cells the preview keeps when the edit hint shares its row: a hint never hides the text. */
const QUEUED_HINT_MIN_PREVIEW = 8

/** One numbered row of the strip: `  ↳ Queued (2): <single-line preview>[ · ↑ to edit]`. */
function queuedRow(index: number, prompt: string, hint: boolean, width: number): RenderedLine {
  const prefix = `${QUEUED_MARKER}${index}): `
  const preview = prompt.replace(/\s+/g, ' ').trim()
  const prefixW = cellWidth(prefix)
  const hintW = cellWidth(QUEUED_EDIT_HINT)
  const withHint = hint && width - prefixW - hintW >= QUEUED_HINT_MIN_PREVIEW
  if (prefixW >= width) {
    // Too narrow for the marker: one clipped dim row is better than an overflowing one.
    return { spans: [{ text: fitText(`${prefix}${preview}${hint ? QUEUED_EDIT_HINT : ''}`, width), dim: true }] }
  }
  const room = Math.max(0, width - prefixW - (withHint ? hintW : 0))
  const spans: Span[] = [{ text: prefix, color: 'accent', dim: true }]
  if (room > 0) spans.push({ text: fitText(preview, room) })
  if (withHint) spans.push({ text: QUEUED_EDIT_HINT, dim: true })
  return { spans: mergeSpans(spans) }
}

/** The overflow row: `  … +N more queued[ · ↑ to edit]`. */
function queuedOverflowRow(more: number, hint: boolean, width: number): RenderedLine {
  const base = `  … +${more} more queued`
  const hintW = cellWidth(QUEUED_EDIT_HINT)
  if (hint && cellWidth(base) + hintW <= width) {
    return { spans: [{ text: base, color: 'accent', dim: true }, { text: QUEUED_EDIT_HINT, dim: true }] }
  }
  return { spans: [{ text: fitText(base, width), color: 'accent', dim: true }] }
}

/**
 * The strip above the prompt listing follow-up prompts queued while a turn was busy
 * (`Tab`). Empty when nothing is queued: an unused strip costs no row.
 *
 * At most {@link QUEUED_PROMPT_ROWS} rows. Each queued prompt is flattened onto one row
 * (its newlines become spaces) and numbered in queue order; when more are waiting than
 * fit, the last row becomes `… +N more queued` instead of the third prompt. Every row is
 * clamped to `width` (the 1-row invariant), and the last row carries a dim `↑ to edit`
 * hint when there is room for it beside the text.
 */
export function queuedPromptLines(queued: readonly string[], width: number): RenderedLine[] {
  if (queued.length === 0) return []
  const w = Math.max(4, Math.floor(Number.isFinite(width) ? width : 4))
  const overflow = queued.length > QUEUED_PROMPT_ROWS
  const shown = overflow ? queued.slice(0, QUEUED_PROMPT_ROWS - 1) : queued
  const out: RenderedLine[] = []
  shown.forEach((prompt, i) => {
    const last = !overflow && i === shown.length - 1
    out.push(queuedRow(i + 1, prompt, last, w))
  })
  if (overflow) out.push(queuedOverflowRow(queued.length - shown.length, true, w))
  return out
}

export interface FooterHint { text: string; flash: boolean }

function busyState(state: SessionState): boolean {
  return state.inFlight || state.status === 'running'
}

function runningTool(state: SessionState): Extract<Item, { kind: 'tool-call' }> | undefined {
  const results = new Set(state.items.filter(item => item.kind === 'tool-result').map(item => item.callId))
  let running: Extract<Item, { kind: 'tool-call' }> | undefined
  for (const item of state.items) {
    if (item.kind === 'tool-call' && !results.has(item.callId)) running = item
  }
  return running
}

/** A running bash tool's command flattened and sanitized onto one line. */
function bashActivityCommand(args: string): string {
  let command = args
  try {
    const parsed = JSON.parse(args) as { command?: unknown }
    if (typeof parsed.command === 'string') command = parsed.command
  } catch { /* raw arguments */ }
  return sanitizeTerminalText(command).replace(/\s+/g, ' ').trim()
}

/**
 * "While the model works": the blinking dot, shimmering what-it-is-doing, an optional inline
 * running-command detail and the clock/tokens/esc tail — always one row, so the viewport
 * never jumps while a turn alternates between Thinking, Writing and Running.
 */
export function activityLines(
  state: SessionState,
  p: Palette,
  width: number,
  nowMs: number,
  profile?: ProfileExtension,
  rail: TurnRail = FREEHAND_RAIL,
  density?: DensityStyle,
): RenderedLine[] {
  const activeProfile = profile ?? (state.profileExtension as ProfileExtension | undefined) ?? EMPTY_PROFILE
  // A profile may hide the row completely when its transcript already carries live activity
  // (the Flare worker lanes): returning nothing makes every caller's row accounting — the
  // fullscreen viewport, the inline live region and the mouse hit-test offsets — reclaim
  // the row in lockstep, because they all size the block from `activity.length`.
  if (activeProfile.chrome?.hideActivityLine === true) return []
  const mainBusy = busyState(state)
  const tool = mainBusy ? runningTool(state) : undefined
  // A profile may have its own busy state (e.g. a side question running while the main
  // turn is idle) and its own phrase for what the model is doing.
  const status = activeProfile.chrome?.activityStatus?.(state, tool, nowMs)
  if (!mainBusy && status === undefined) return []
  const now = nowMs / 1000
  // The block always keeps its leading cap row so every caller's row accounting (viewport,
  // inline live region, mouse offsets) stays in lockstep; a spineless rail paints the cap empty
  // rather than drawing a spine glyph the rail asked to drop.
  const out: RenderedLine[] = [rail.hasSpine ? { spans: [{ text: ' ┆', color: 'rule' }] } : { spans: [] }]
  const liveReasoning = state.live.reasoning.length > 0 ? state.live.reasoning : (state.draft?.reasoning ?? '')
  const liveText = state.live.text.length > 0 ? state.live.text : (state.draft?.text ?? '')
  const liveTitle = liveReasoning.length > 0 && liveText.length === 0 ? reasoningTitle(liveReasoning).title : ''
  // The core ladder, with the profile's own phrase taking the running-tool step's place.
  let doing: string | undefined = mainBusy ? undefined : status?.doing
  if (doing === undefined) {
    if (state.stopping) doing = 'Stopping'
    else if (tool !== undefined && tool.name === 'bash') doing = 'Running'
    else if (mainBusy && status !== undefined && status.doing.length > 0) doing = status.doing
    else if (liveTitle.length > 0) doing = liveTitle
    else if (liveText.length > 0) doing = 'Writing'
    else doing = 'Thinking'
  }
  const parts: string[] = []
  if (mainBusy) {
    if (state.runStartedAt !== undefined) parts.push(duration(Math.max(0, (nowMs - state.runStartedAt) / 1000)))
    const draftChars = state.draft === undefined ? 0 : state.draft.text.length + state.draft.reasoning.length
    const tokens = Math.round((state.draft === undefined ? state.streamChars : draftChars) / 4)
    if (tokens > 0) parts.push(`↓ ${kfmt(tokens).toLowerCase()} tokens`)
    if (!state.stopping) parts.push('esc to interrupt')
  } else if (status?.parts !== undefined) {
    parts.push(...status.parts)
  }
  // The block is strictly cap + one activity row (+ the trailing spacer unless compact).
  // The label, an optional inline detail (a running bash command and its own clock) and the
  // tail are fitted into `width` and clamped, so the row count is constant across Thinking /
  // Writing / Running. Callers size their chrome from `activityLines().length` (fullscreen
  // viewport height, popup budget, mouse offsets, inline live region): a second `$ command`
  // row here made the whole viewport jump a row every time the activity alternated.
  const w = Math.max(1, Math.floor(width))
  const dotText = ` ${DOT} `
  const dotWidth = cellWidth(dotText)
  const labelText = sanitizeTerminalText(doing.endsWith('…') ? doing : `${doing}…`).replace(/\s+/g, ' ').trim()
  const labelWidth = cellWidth(labelText)
  const bash = tool !== undefined && tool.name === 'bash'
    ? {
        command: bashActivityCommand(tool.args),
        clock: ` · ${duration(Math.max(0, (nowMs - tool.startedAt) / 1000))}`,
      }
    : undefined
  const bashPrefix = '  $ '
  const bashPrefixWidth = cellWidth(bashPrefix)
  /** Narrowest truncated command body kept inline (the ellipsis included). */
  const MIN_COMMAND_BODY = 2
  const tailOf = (list: string[]): string => list.length > 0 ? `  ${list.join(' · ')}` : ''
  // Shed the trailing tail segments (esc hint, tokens, duration) before the label or the
  // inline command stub, keeping the full label whenever the width permits it.
  const detailFloor = bash === undefined ? 0 : bashPrefixWidth + MIN_COMMAND_BODY
  while (parts.length > 0 && dotWidth + labelWidth + detailFloor + cellWidth(tailOf(parts)) > w) parts.pop()
  const tail = tailOf(parts)
  const contentBudget = Math.max(0, w - dotWidth - cellWidth(tail))
  let labelRoom = contentBudget
  const detailSpans: Span[] = []
  if (bash !== undefined) {
    if (contentBudget >= labelWidth + bashPrefixWidth + MIN_COMMAND_BODY && bash.command.length > 0) {
      labelRoom = labelWidth
      const room = contentBudget - labelWidth
      const commandWidth = cellWidth(bash.command)
      const clockWidth = cellWidth(bash.clock)
      let bodyRoom = 0
      let withClock = false
      if (bashPrefixWidth + commandWidth + clockWidth <= room) {
        bodyRoom = commandWidth
        withClock = true
      } else if (bashPrefixWidth + commandWidth <= room) {
        bodyRoom = commandWidth
      } else if (room >= bashPrefixWidth + 4 + clockWidth) {
        bodyRoom = room - bashPrefixWidth - clockWidth
        withClock = true
      } else if (room >= bashPrefixWidth + MIN_COMMAND_BODY) {
        bodyRoom = room - bashPrefixWidth
      }
      if (bodyRoom > 0) {
        detailSpans.push(
          { text: bashPrefix, color: 'shell' },
          { text: fitText(bash.command, bodyRoom) },
          ...(withClock ? [{ text: bash.clock, dim: true }] : []),
        )
      }
    } else {
      labelRoom = Math.min(labelWidth, contentBudget)
    }
  }
  const label = labelRoom > 0 ? fitText(labelText, labelRoom) : ''
  const pulse = 0.5 + 0.5 * Math.sin(now * 2 * Math.PI / BREATH)
  const dot: Span = { text: dotText, color: tint(p.dim, p.accent, 0.35 + 0.65 * pulse) }
  const colors = shimmerColors([...label].length, now, p)
  const shimmer: Span[] = [...label].map((ch, index) => ({ text: ch, color: colors[index] }))
  const spans: Span[] = [dot, ...shimmer, ...detailSpans]
  if (tail.length > 0) spans.push({ text: tail, dim: true })
  out.push({ spans: clampRow(spans, w) })
  // Compact density drops the trailing blank row that separates the activity block from the
  // prompt; the block still ends where the rail's own spacing puts it.
  if (density !== 'compact') out.push({ spans: [] })
  return out
}

/** flare-code's footer spinner frames (braille). */
export const FOOTER_SPINNER = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏']

/** Context-window fill levels at which the footer's context readout turns warn / error. */
export const CONTEXT_WARN_LEVEL = 0.8
export const CONTEXT_CRITICAL_LEVEL = 0.95

function flattenSpans(spans: Span[]): string {
  return spans.map(span => span.text).join('')
}

function clipSpans(spans: Span[], width: number): Span[] {
  const clipped: Span[] = []
  let used = 0
  for (const span of spans) {
    let text = ''
    for (const ch of span.text) {
      const w = cellWidth(ch)
      if (used + w > width) break
      text += ch
      used += w
    }
    if (text.length > 0) clipped.push({ ...span, text })
  }
  return clipped
}

function pathBase(path: string): string {
  const trimmed = path.replace(/\/+$/, '')
  const parts = trimmed.split('/')
  return parts[parts.length - 1] ?? ''
}

/**
 * Ink the ` DSH ` badge's lettering so it contrasts with its own `code` background.
 *
 * A truecolor `code` token takes a fixed hex ink chosen from the palette's polarity (FreeHand's
 * dark-ink-on-light-code / light-ink-on-dark-code). An ANSI or adaptive `code` token (`'cyan'`
 * for the terminal-native theme, or `''` for the terminal default) is painted by the terminal's
 * own 16-colour theme, so the ink must be an ANSI name too: `'black'` over a named ANSI
 * background, and the terminal's default foreground (no ink at all) over the default background.
 * Mixing a hex ink onto an ANSI background is what broke contrast on light and adaptive themes.
 */
function badgeFgFor(p: Palette): string | undefined {
  if (!isHexColor(p.code)) return p.code.length > 0 ? 'black' : undefined
  return isDark(p) ? '#0B0B0C' : '#F5F5F2'
}

/**
 * The footer, following flare-code's render_footer: a badge, the model and effort, the repo, a working spinner
 * with the Esc hint, and a muted telemetry block (tokens/s, context use, cache hit), degrading by width the way
 * flare's does. FreeHand's flash and `? for shortcuts` hint are kept.
 *
 * `footer` selects the chrome level: `'full'` (default) shows the telemetry block, `'minimal'`
 * hides the `tok/s` rate and the cache `hit %` while keeping identity, spinner, profile badges and
 * every context-pressure warning at or above 80% — the footer stays one row at every width.
 */
export function footerLine(
  state: SessionState,
  p: Palette,
  width: number,
  hint: FooterHint,
  nowMs: number = Date.now(),
  profile?: ProfileExtension,
  footer: FooterStyle = 'full',
): RenderedLine {
  const busy = busyState(state)
  const minimal = footer === 'minimal'
  const badgeFg = badgeFgFor(p)
  const effort = state.route.reasoningEffort
  const effortText = effort !== undefined && effort.length > 0 ? effort : undefined
  const repo = pathBase(state.cwd)
  const badges = profile?.chrome?.footerBadges?.(state, width) ?? []
  const frame = FOOTER_SPINNER[Math.floor(nowMs / 100) % FOOTER_SPINNER.length] ?? '⠋'
  const secs = state.runStartedAt === undefined ? 0 : Math.max(0, Math.floor((nowMs - state.runStartedAt) / 1000))

  // Live rate counts only time the model spent streaming this step, not tool execution/waits in the turn;
  // once the step's stream is finished, keep showing that step's rate instead of decaying.
  const draftChars = state.draft === undefined ? 0 : state.draft.text.length + state.draft.reasoning.length
  const streamElapsed = state.draft !== undefined
    ? (nowMs - state.draft.startedAt) / 1000
    : state.streamStartedAt === undefined ? 0 : (nowMs - state.streamStartedAt) / 1000
  const liveChars = state.draft !== undefined ? draftChars : state.stepChars
  const liveRate = busy && liveChars > 0 && streamElapsed > 0.05 ? (liveChars / 4) / streamElapsed : undefined
  const rate = liveRate ?? state.tokensPerSec
  const cache = state.usage?.cacheReadTokens ?? 0
  const contextTokens = state.usage === undefined ? undefined : (state.usage.inputTokens ?? 0) + cache

  // The readout in both widths: full carries the token counts, compact is just the percentage.
  // The pressure colour belongs to the readout, never to the layout: a narrow footer keeps it.
  const contextReadout = ((): { full: Span[]; compact: Span[]; pressure: boolean } | undefined => {
    if (contextTokens === undefined) return undefined
    const ctxWindow = state.contextWindow
    if (ctxWindow === undefined || ctxWindow <= 0) {
      const text = `ctx ${kfmt(contextTokens)}`
      return { full: [{ text }], compact: [{ text }], pressure: false }
    }
    const level = Math.min(1, contextTokens / ctxWindow)
    const pct = Math.round(level * 100)
    // A nearly full context window is the one thing in the telemetry worth looking at:
    // it turns warn-coloured with a marker at 80%, and err-bold at 95%.
    const label = (body: string): Span[] => {
      if (level >= CONTEXT_CRITICAL_LEVEL) return [{ text: `⚠ ${body}`, color: 'err', bold: true }]
      if (level >= CONTEXT_WARN_LEVEL) return [{ text: `⚠ ${body}`, color: 'warn' }]
      return [{ text: body }]
    }
    return {
      full: label(`context ${pct}% ${kfmt(contextTokens)}/${kfmt(ctxWindow)}`),
      compact: label(`ctx ${pct}%`),
      pressure: level >= CONTEXT_WARN_LEVEL,
    }
  })()
  const hitPart: Span[] | undefined = cache > 0 && contextTokens !== undefined && contextTokens > 0
    ? [{ text: `hit ${Math.min(100, Math.round(100 * cache / contextTokens))}%` }]
    : undefined

  // The optional segments. They start at the full wide layout and are shed — lowest priority
  // first — only when the row does not fit, so every span keeps its colour on a phone.
  const connecting = state.connecting === true
  const cfg = {
    repo: width >= 100 && repo.length > 0,
    idleHint: !busy && !connecting && !hint.flash,
    esc: width >= 96,
    hit: true,
    rate: true,
    compactContext: false,
    compactDivider: false,
    showEffort: effortText !== undefined,
    effortLong: true,
    badges: true,
    compactSpinner: false,
    modelWidth: 26,
    profileWidth: 16,
    showModel: true,
    showProfile: true,
    flashWidth: undefined as number | undefined,
  }

  const build = (): { left: Span[]; right: Span[] } => {
    const left: Span[] = [
      badgeFg === undefined
        ? { text: ' DSH ', bg: 'code', bold: true }
        : { text: ' DSH ', bg: 'code', color: badgeFg, bold: true },
    ]
    if (cfg.showProfile) left.push({ text: ` / ${fitText(state.profile, cfg.profileWidth)} `, color: 'code' })
    if (cfg.showModel) left.push({ text: fitText(state.route.model, cfg.modelWidth), color: 'text' })
    if (cfg.showEffort && effortText !== undefined) {
      left.push({ text: cfg.effortLong ? ` · effort ${effortText}` : ` · ${effortText}`, color: 'code' })
    }
    if (cfg.repo) left.push({ text: ` · ${fitText(repo, 18)}`, dim: true })
    // Profile badges (e.g. DST's plan/goal/permission state) join the left group after the
    // core identity spans; the core itself contributes none.
    if (cfg.badges) for (const badge of badges) left.push(badge)

    const right: Span[] = []
    if (connecting) {
      // The shell is up before `connect()` resolved (v0.6.2 Pass 2 P4): the footer names the
      // profile being connected to instead of the idle hint, and the composer stays live.
      right.push({
        text: cfg.compactSpinner
          ? `${frame} connecting…`
          : `${frame} Connecting to ${fitText(state.profile, 24)}…`,
        color: 'code', bold: true,
      })
    } else if (busy) {
      const label = state.stopping ? 'Stopping' : 'Working'
      right.push({
        text: cfg.compactSpinner
          ? `${frame} ${state.stopping ? 'stop ' : ''}${secs}s`
          : `${frame} ${label}… ${secs}s`,
        color: 'code', bold: true,
      })
      if (cfg.esc) right.push({ text: ` · ${state.stopping ? 'Esc again' : 'Esc abort'}`, dim: true })
    }
    if (hint.flash) {
      if (right.length > 0) right.push({ text: '   ' })
      right.push({
        text: cfg.flashWidth === undefined ? hint.text : fitText(hint.text, cfg.flashWidth),
        color: 'warn',
      })
    } else if (cfg.idleHint) {
      if (right.length > 0) right.push({ text: '   ' })
      right.push({ text: hint.text, dim: true })
    }

    const telemetry: Span[][] = []
    if (!minimal && cfg.rate && rate !== undefined && rate > 0) telemetry.push([{ text: `${rate.toFixed(1)} tok/s` }])
    // `minimal` keeps the context readout only while it is a pressure warning: the percentage is
    // the one number that can still change what the user must do (compact the conversation).
    if (contextReadout !== undefined && (!minimal || contextReadout.pressure)) {
      telemetry.push(cfg.compactContext ? contextReadout.compact : contextReadout.full)
    }
    if (!minimal && cfg.hit && hitPart !== undefined) telemetry.push(hitPart)
    if (telemetry.length > 0) {
      if (right.length > 0) right.push({ text: cfg.compactDivider ? ' │ ' : '  │  ', color: 'rule' })
      telemetry.forEach((part, index) => {
        if (index > 0) right.push({ text: ' · ', dim: true })
        for (const span of part) {
          right.push(span.color === undefined && span.bg === undefined && span.dim !== true ? { ...span, dim: true } : span)
        }
      })
    }
    return { left, right }
  }

  const fits = (row: { left: Span[]; right: Span[] }): boolean => {
    const leftWidth = cellWidth(flattenSpans(row.left))
    if (row.right.length === 0) return leftWidth <= width
    return leftWidth + cellWidth(flattenSpans(row.right)) + 2 <= width
  }

  // Shed in priority order: repo, idle hint, Esc hint, cache hit, tok/s, compact the context
  // readout and divider, shorten then drop the effort (and profile badges), compact the
  // spinner, tighten then drop the model, then the profile.
  const degradations: Array<() => void> = [
    () => { cfg.repo = false },
    () => { cfg.idleHint = false },
    () => { cfg.esc = false },
    () => { cfg.hit = false },
    () => { cfg.rate = false },
    () => { cfg.compactContext = true; cfg.compactDivider = true },
    () => { cfg.effortLong = false },
    () => { cfg.showEffort = false; cfg.badges = false },
    () => { cfg.compactSpinner = true },
    () => { cfg.modelWidth = 14; cfg.profileWidth = 10 },
    () => { cfg.showModel = false },
    () => { cfg.showProfile = false },
  ]
  let row = build()
  for (const step of degradations) {
    if (fits(row)) break
    step()
    row = build()
  }

  // A flash longer than the whole line gives up its own text, not its colour, and never
  // pushes the context readout or the spinner off the row.
  if (!fits(row) && hint.flash) {
    const flashWidth = cellWidth(hint.text)
    const otherRight = cellWidth(flattenSpans(row.right)) - flashWidth
    const room = width - cellWidth(flattenSpans(row.left)) - otherRight - 2
    if (room > 0) {
      cfg.flashWidth = room
      row = build()
    }
  }

  const leftWidth = cellWidth(flattenSpans(row.left))
  const spans: Span[] = row.right.length === 0
    ? row.left
    : [...row.left, { text: ' '.repeat(Math.max(0, width - leftWidth - cellWidth(flattenSpans(row.right)))) }, ...row.right]
  // The last resort (a terminal too narrow for even ` DSH ` plus the spinning clock) clips the
  // composed spans, which keeps every surviving span's colour instead of flattening to dim.
  return { spans: cellWidth(flattenSpans(spans)) <= width ? spans : clipSpans(spans, width) }
}

/**
 * The slice of a popup — the `/` menu or the `@` file menu — that one frame paints.
 *
 * A popup paints its choices and, when it cannot show every match, one pagination footer
 * (`3 of 24 · ↑↓ for more`). Both are rows of the same budget: on a short terminal the
 * frame has less room than {@link MENU_ROWS} plus a footer, and rows painted past the
 * frame are scrolled off the screen — so the painted rows no longer sit where the click
 * hit map expects them, and a click on the visible footer ran a hidden command
 * (re-audit H04).
 *
 * The window is bounded by `maxRows`, the rows the frame can actually give the popup
 * (choices plus footer). The footer keeps its row whenever the window has to hide
 * matches, so a truncated list is still counted; a frame with room for one row only shows
 * the selected choice. The selection always stays inside the slice.
 *
 * @param total number of matches
 * @param index the selected match
 * @param maxRows rows available to the popup, choices and footer together
 */
export function popupWindow(
  total: number,
  index: number,
  maxRows: number = MENU_ROWS + 1,
): { start: number; end: number; footer: boolean } {
  if (total <= 0) return { start: 0, end: 0, footer: false }
  const budget = Math.max(1, Math.floor(maxRows))
  let size = Math.min(MENU_ROWS, total, budget)
  let footer = total > size
  // A window that hides matches spends a row on the footer that counts them.
  if (footer && size + 1 > budget) size -= 1
  if (size < 1) {
    // One row of budget: the selected choice alone is worth more than the footer alone.
    size = 1
    footer = false
  }
  const start = Math.max(0, Math.min(index - Math.floor(size / 2), total - size))
  return { start, end: start + size, footer }
}

/**
 * The `/` menu: " ❯ " + label + description, up to eight rows, the rest counted under it.
 * `maxRows` bounds the painted block (choices and footer together) to what the frame has
 * left — see {@link popupWindow}.
 */
export function menuLines(
  input: string,
  p: Palette,
  width: number,
  index: number,
  available?: ReadonlySet<string>,
  extraCommands?: readonly CommandSpec[],
  capabilities?: readonly string[],
  maxRows?: number,
): RenderedLine[] {
  const matches = menuMatches(input, available, extraCommands, capabilities)
  if (matches.length === 0) return []
  const window = popupWindow(matches.length, index, maxRows ?? MENU_ROWS + 1)
  const rows = matches.slice(window.start, window.end)
  const labelW = Math.min(Math.max(...matches.map(command => cellWidth(command.name))) + 3, 40, Math.max(width - 4, 10))
  const out: RenderedLine[] = []
  rows.forEach((command, offset) => {
    const at = window.start + offset
    const selected = at === index
    const spans: Span[] = selected
      ? [{ text: ' ❯ ', color: 'accent' }, { text: padText(fitText(command.name, labelW - 1), labelW), color: 'accent', bold: true }]
      : [{ text: '   ' }, { text: padText(fitText(command.name, labelW - 1), labelW) }]
    if (command.about.length > 0 && width - labelW - 4 >= 12) {
      spans.push({ text: fitText(command.about, width - labelW - 4), ...(selected ? { color: 'accent' } : { dim: true }) })
    }
    // ` ❯ ` / `   ` is the selection marker, not part of the command text.
    // `selectable` is the match this row names, so a click reads the rendered row: the
    // pagination footer below carries none and is not a command.
    out.push({ spans, decor: 3, selectable: at })
  })
  if (window.footer) {
    out.push({ spans: [{ text: fitText(`   ${index + 1} of ${matches.length} · ↑↓ for more`, width), dim: true }], decor: Math.min(3, width) })
  }
  return out
}

/**
 * The `@` file menu: the same grammar as the `/` menu — ` ❯ ` on the selected row, a
 * `▸ ` / `+ ` kind mark, the path and a dim `dir` / `file` label — with the rest counted
 * under it. Every row is one screen row no wider than `width`. `maxRows` bounds the
 * painted block (choices and footer together) to what the frame has left, as for
 * {@link menuLines}.
 */
export function fileMenuLines(
  matches: readonly FileCandidate[],
  query: string,
  p: Palette,
  width: number,
  index: number,
  maxRows?: number,
): RenderedLine[] {
  if (matches.length === 0) return []
  const out: RenderedLine[] = []
  const selectedRow = Math.max(0, Math.min(matches.length - 1, index))
  const window = popupWindow(matches.length, selectedRow, maxRows ?? MENU_ROWS + 1)
  const start = window.start
  const end = window.end
  for (let at = start; at < end; at += 1) {
    const candidate = matches[at]
    if (candidate === undefined) continue
    const selected = at === selectedRow
    const mark = candidate.kind === 'directory' ? '▸ ' : '+ '
    const kind = candidate.kind === 'directory' ? 'dir' : 'file'
    const labelWidth = cellWidth(kind) + 1
    const room = Math.max(1, width - 5 - labelWidth)
    const path = fitText(candidate.path, room)
    const spans: Span[] = selected
      ? [
          { text: ' ❯ ', color: 'accent' },
          { text: mark, color: 'accent' },
          { text: path, color: 'accent', bold: true },
        ]
      : [{ text: '   ' }, { text: mark, dim: true }, { text: path }]
    spans.push({ text: ` ${kind}`, ...(selected ? { color: 'accent' } : { dim: true }) })
    const merged = cellWidth(plain(spans)) <= width ? spans : clampRow(spans, width)
    // ` ❯ ` and the kind mark are chrome: a drag copies the path and its label.
    out.push({ spans: merged, decor: Math.min(5, width), selectable: at })
  }
  if (window.footer) {
    out.push({
      spans: [{ text: fitText(`   ${selectedRow + 1} of ${matches.length} · ↑↓ for more`, width), dim: true }],
      decor: Math.min(3, width),
    })
  }
  return out
}

/**
 * One shortcut wrapped to the terminal width under a two-cell indent.
 *
 * The aligned columns of the grid are rejected when even a single column does not fit (a
 * narrow terminal): `sanitizeRow` would cut the description off at the gate and the user
 * would lose the text the grid exists to show. Wrapping keeps the key and its whole
 * description, and the continuation rows stay under the same indent.
 */
function narrowShortcutLines(key: string, what: string, width: number): RenderedLine[] {
  const indent = '  '
  const indentWidth = cellWidth(indent)
  const bodyWidth = Math.max(4, width - indentWidth)
  // Words, not characters: the key is one accented run, the description arrives as dim
  // words each carrying its own leading space, so a wrap lands between words when it can.
  const words: Span[] = [
    { text: key, color: 'accent' },
    ...what.split(' ').filter(word => word.length > 0).map((word): Span => ({ text: ` ${word}`, dim: true })),
  ]
  const rows: Span[][] = [[]]
  let used = 0
  const push = (span: Span): void => { rows[rows.length - 1]!.push(span); used += cellWidth(span.text) }
  for (const word of words) {
    const w = cellWidth(word.text)
    if (used + w <= bodyWidth) { push(word); continue }
    if (used > 0) { rows.push([]); used = 0 }
    if (w <= bodyWidth) { push({ ...word, text: word.text.trimStart() }); continue }
    // A single word wider than the row is broken across rows (never dropped).
    for (const line of wrapSpans([{ ...word, text: word.text.trimStart() }], bodyWidth)) {
      if (used > 0) { rows.push([]); used = 0 }
      for (const span of line.spans) push(span)
    }
  }
  return rows
    .filter(row => row.length > 0)
    .map((row, index) => ({
      spans: mergeSpans([{ text: indent }, ...row]),
      decor: indentWidth,
      ...(index > 0 ? { softWrap: true } : {}),
    }))
}

/**
 * The `?` overlay: shortcuts in as many columns as fit, paged when taller than the footer
 * allows. When a single aligned column is wider than the terminal the grid falls back to
 * one wrapped block per shortcut, so every row fits the width and no description is cut.
 */
export function helpGridLines(
  p: Palette,
  width: number,
  rows: number,
  page: number,
  busy: boolean,
  shortcuts: ReadonlyArray<[string, string]> = SHORTCUTS,
): { lines: RenderedLine[]; page: number; pages: number } {
  const keyW = Math.max(...shortcuts.map(([key]) => cellWidth(key))) + 1
  const whatW = Math.max(...shortcuts.map(([, what]) => cellWidth(what))) + 1
  const colW = 2 + keyW + whatW
  // One column of the grid cannot fit: align-and-pad would overflow, so wrap instead.
  const grid: RenderedLine[][] = []
  if (colW > width) {
    for (const [key, what] of shortcuts) grid.push(narrowShortcutLines(key, what, width))
  } else {
    const cols = Math.max(1, Math.min(3, Math.floor((width - 1) / colW)))
    const rowCount = Math.ceil(shortcuts.length / cols)
    for (let r = 0; r < rowCount; r++) {
      const spans: Span[] = []
      for (let c = 0; c < cols; c++) {
        const entry = shortcuts[c * rowCount + r]
        if (entry === undefined) continue
        spans.push({ text: `  ${padText(entry[0], keyW)}`, color: 'accent' })
        spans.push({ text: padText(entry[1], whatW), dim: true })
      }
      grid.push([{ spans }])
    }
  }
  const available = Math.max(2, rows - 5 - (busy ? 2 : 0))
  const totalLines = grid.reduce((sum, block) => sum + block.length, 0)
  const paged = totalLines > available
  const count = Math.max(1, paged ? available - 1 : available)
  // Pack whole blocks into pages: a wrapped shortcut never straddles a page break.
  const pageLines: RenderedLine[][] = []
  let current: RenderedLine[] = []
  for (const block of grid) {
    if (current.length > 0 && current.length + block.length > count) {
      pageLines.push(current)
      current = []
    }
    current.push(...block)
  }
  if (current.length > 0) pageLines.push(current)
  if (pageLines.length === 0) pageLines.push([])
  const pages = pageLines.length
  const at = Math.min(Math.max(0, page), pages - 1)
  const out = [...pageLines[at]!]
  if (paged) out.push({ spans: [{ text: fitText(` ${at + 1}/${pages} · ↑↓ more · esc close`, width), dim: true }] })
  return { lines: out, page: at, pages }
}

export interface PickerRow {
  label: string
  detail?: string
  value: string
  /** Extra metadata local filtering searches but never paints (e.g. a full session id). */
  keywords?: string
  /**
   * The exact (trimmed) query a host full-text search matched this row for: keeps a
   * body-matched session row visible even when its label/detail do not literally
   * contain a folded query.
   */
  searchMatch?: string
}

export interface Picker {
  action: 'model' | 'effort' | 'thinking' | 'approval' | 'question' | 'session' | 'permission' | 'preset' | 'history' | 'rewind' | 'rewind-confirm' | 'delete-confirm' | 'theme' | 'config' | 'profile' | 'plugins' | 'plugin-confirm'
  /**
   * Identity of the approval request this picker belongs to (`PendingApproval.id`). Part of
   * the memo key for the wrapped preview rows (see {@link approvalPreviewMemoStats}), so two
   * different requests that happen to carry the same text never share a cached frame.
   */
  approvalId?: string
  title: string
  subtitle?: string
  rows: PickerRow[]
  index: number
  filter: string
  filterable: boolean
  allowTyped?: boolean
  /** A profile's picker (`action === 'profile'`): called with the chosen row's value. */
  onSelect?: (value: string) => void | Promise<void>
  /** What choosing a row in a `session` picker does (default `resume`; `delete` confirms deletion). */
  sessionAction?: 'resume' | 'delete'
  /** The session a `delete-confirm` picker will delete (title and id named in its subtitle). */
  deleteTarget?: { sessionId: string; title: string }
  /** The plugin a `plugin-confirm` picker is about to disable. */
  pluginTarget?: { entryId: string; displayId?: string; confirmReason?: string }
  /** Contextual status/hint line painted under the picker rows (e.g. "Enabled x (live)"). */
  hint?: string
  /** Tone of {@link hint}; defaults to the accent colour. */
  hintTone?: 'accent' | 'dim' | 'warn' | 'err'
  /**
   * Prominent content drawn between the subtitle and the rows — an approval's command
   * or file path. Each entry is one logical line; it is wrapped to the picker body and
   * capped at {@link PREVIEW_MAX_ROWS} rows so it can never push the choices off screen.
   */
  preview?: Span[][]
}

export function effectiveRows(picker: Picker): PickerRow[] {
  const rows = [...picker.rows]
  const query = picker.filter.trim()
  if (picker.allowTyped === true && query.length > 0 && !rows.some(row => row.label === query)) {
    rows.push({ label: `Use “${query}”`, detail: 'a name the service did not list', value: `typed:${query}` })
  }
  return rows
}

export function pickerShown(picker: Picker): number[] {
  const rows = effectiveRows(picker)
  const rawQuery = picker.filter.trim()
  const query = rawQuery.toLowerCase()
  const found: number[] = []
  rows.forEach((row, index) => {
    if (picker.allowTyped === true && index === picker.rows.length) { found.push(index); return }
    if (query.length === 0
      || row.label.toLowerCase().includes(query)
      || (row.detail ?? '').toLowerCase().includes(query)
      || (row.keywords ?? '').toLowerCase().includes(query)
      || (row.searchMatch !== undefined && row.searchMatch === rawQuery)) found.push(index)
  })
  return found
}

function wrapWords(text: string, width: number): string[] {
  const lines: string[] = []
  let line = ''
  for (const word of text.split(' ')) {
    if (line.length > 0 && cellWidth(line) + 1 + cellWidth(word) > width) {
      lines.push(line)
      line = ''
    }
    if (line.length > 0) { line = `${line} ${word}`; continue }
    if (cellWidth(word) <= width) { line = word; continue }
    // A single word wider than the row (a pasted URL, a long hash) is broken by cell
    // width rather than allowed to overflow the terminal.
    let chunk = ''
    for (const ch of word) {
      if (chunk.length > 0 && cellWidth(chunk) + cellWidth(ch) > width) { lines.push(chunk); chunk = '' }
      chunk += ch
    }
    line = chunk
  }
  if (line.length > 0 || lines.length === 0) lines.push(line)
  return lines
}

/**
 * Rows an approval preview may occupy on a tall terminal. A full command is what the user
 * is being asked to approve, so the preview is given the room it needs (a 180-character
 * command with a trailing pipe is never cut at a sensible width); the caller lowers this
 * from the terminal's height budget when the screen is short (`previewRows`'s `maxRows`).
 */
export const PREVIEW_MAX_ROWS = 16

/**
 * Collapse one preview line onto a single compact row: CRLF/CR become LF, whitespace runs
 * (newlines included) become one space, and leading/trailing spaces are trimmed from the
 * first and last span. Span styling is kept in place, so `$ ` stays bold-shell and the
 * command stays code-coloured. A line that was only whitespace compacts to `[]`.
 */
function compactPreviewLine(line: readonly Span[]): Span[] {
  const out: Span[] = []
  for (const span of line) {
    const text = span.text.replace(/\r\n?/g, '\n').replace(/\s+/g, ' ')
    if (text.length > 0) out.push({ ...span, text })
  }
  const first = out[0]
  if (first !== undefined) {
    first.text = first.text.replace(/^ /, '')
    if (first.text.length === 0) out.shift()
  }
  const last = out[out.length - 1]
  if (last !== undefined) {
    last.text = last.text.replace(/ $/, '')
    if (last.text.length === 0) out.pop()
  }
  return out
}

/**
 * Split a free-form approval preview string (a command, a path) into its logical lines:
 * CRLF/CR become LF and blank (space/tab-only) lines are dropped so a command written as
 * `git status\n\n\n\n\ncurl … | sh` can never hide its tail behind empty rows.
 *
 * The lines are NOT joined back together: each one becomes its own preview row. Joining
 * with ` ; ` turned `ls -la # list the files\ncurl … | sh` into a single `ls -la # list the
 * files ; curl …` row, where line 2 read like part of line 1's `#` comment — and it also
 * collapsed the newline of `#` comments that hide the rest of a real command.
 */
function previewTextLines(text: string): string[] {
  return String(text ?? '')
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .filter(line => !/^[ \t]*$/.test(line))
}

/** The warning row shown whenever an approval preview contained control characters. */
export const CONTROL_WARNING_TEXT = '⚠ contains control characters'

/** The most UTF-8 bytes of approval preview payload that are stored and rendered (256 KiB). */
export const APPROVAL_PREVIEW_MAX_BYTES = 256 * 1024

/** The most logical preview lines a stored/rendered approval payload may carry (5,000). */
export const APPROVAL_PREVIEW_MAX_LINES = 5_000

/**
 * The explicit warning row shown when an approval preview payload exceeded the display cap
 * and was cut: what is on screen is NOT the whole command, and the choice is "reject if
 * unsure" rather than "approve what is visible".
 */
export const APPROVAL_TRUNCATED_WARNING_TEXT = '⚠ command truncated (exceeds display cap — reject if unsure)'

/** UTF-8 bytes of the code point starting at `index` (1/2/3, or 4 for a surrogate pair). */
function utf8WidthAt(source: string, index: number): number {
  const code = source.charCodeAt(index)
  if (code < 0x80) return 1
  if (code < 0x800) return 2
  if (code >= 0xd800 && code <= 0xdbff && index + 1 < source.length) {
    const next = source.charCodeAt(index + 1)
    if (next >= 0xdc00 && next <= 0xdfff) return 4
  }
  return 3
}

/** Length of the line break at `index` (`\r\n`, `\r` or `\n`), or 0 when there is none. */
function lineBreakLengthAt(source: string, index: number): number {
  const code = source.charCodeAt(index)
  if (code === 0x0a) return 1
  if (code === 0x0d) return source.charCodeAt(index + 1) === 0x0a ? 2 : 1
  return 0
}

/** UTF-8 byte length of `text` (ASCII fast path; the slow path walks code points). */
function utf8ByteLength(text: string): number {
  if (text.length === 0) return 0
  if (!/[^\x00-\x7f]/.test(text)) return text.length
  let bytes = 0
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0
    bytes += code < 0x80 ? 1 : code < 0x800 ? 2 : code < 0x10000 ? 3 : 4
  }
  return bytes
}

/** The longest prefix of `text` that fits in `budget` UTF-8 bytes, on a code-point boundary. */
function sliceToUtf8Bytes(text: string, budget: number): string {
  if (budget <= 0 || text.length === 0) return ''
  if (!/[^\x00-\x7f]/.test(text)) return text.slice(0, budget)
  let bytes = 0
  let end = 0
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0
    const need = code < 0x80 ? 1 : code < 0x800 ? 2 : code < 0x10000 ? 3 : 4
    if (bytes + need > budget) break
    bytes += need
    end += ch.length
  }
  return text.slice(0, end)
}

/**
 * Which warning a row is, from the producer's `warning` mark — never from its text.
 *
 * A row is a warning only because the code that BUILT it said so (this module's own builders,
 * the core tool-call preview, or a profile's `customizeApproval`). Matching the literal
 * `⚠ command truncated …` text instead meant an untruncated command whose own last line read
 * exactly that was hoisted out of the payload and painted as a warning it was not.
 */
function previewWarningKind(row: readonly Span[]): Span['warning'] | undefined {
  for (const span of row) {
    if (span.warning !== undefined) return span.warning
  }
  return undefined
}

/**
 * The canonical warning row for `kind`, producer-marked so the modal hoists it above the
 * payload. A profile that builds its own approval preview returns this row from
 * `customizeApproval` for a payload it truncated or one that carries control characters;
 * nothing is recognised by text, so a command line that merely reads like the notice stays
 * ordinary payload.
 */
export function approvalWarningRow(kind: 'truncated' | 'control'): Span[] {
  return kind === 'truncated'
    ? [{ text: APPROVAL_TRUNCATED_WARNING_TEXT, color: 'warn', bold: true, warning: 'truncated' }]
    : [{ text: CONTROL_WARNING_TEXT, color: 'warn', bold: true, warning: 'control' }]
}

/** The canonical truncation warning row, producer-marked so the modal hoists it. */
function truncatedWarningRow(): Span[] {
  return approvalWarningRow('truncated')
}

/** The canonical control-character warning row, producer-marked so the modal hoists it. */
function controlWarningRow(): Span[] {
  return approvalWarningRow('control')
}

/**
 * Cut an approval preview payload down to what the modal will store and render: at most
 * {@link APPROVAL_PREVIEW_MAX_LINES} payload rows and {@link APPROVAL_PREVIEW_MAX_BYTES} UTF-8
 * bytes. A 1 MB / 50k-line command therefore costs a bounded pass (only the kept prefix is
 * copied) instead of escaping and wrapping every line on every frame.
 *
 * A warning row that a producer already placed (or our own normaliser did) is kept verbatim
 * and does NOT count against the budget, so normalising an already-capped payload is a fixed
 * point: the same rows and the same single warning.
 */
function capApprovalPreview(preview: readonly Span[][]): { rows: Span[][]; truncated: boolean } {
  const rows: Span[][] = []
  let lines = 0
  let bytes = 0
  let truncated = false
  for (const row of preview) {
    // One pass over the row's spans: the joined text is what the byte budget needs. Rows are
    // kept BY REFERENCE (never cloned): `normalizeCappedPreview` builds fresh spans, and
    // nothing outside it observes the capped rows.
    let text = ''
    let marked = false
    for (const span of row) {
      text += span.text
      if (span.warning !== undefined) marked = true
    }
    // A producer-marked warning row is kept verbatim and costs no budget.
    if (marked) {
      rows.push(row)
      continue
    }
    if (lines >= APPROVAL_PREVIEW_MAX_LINES) {
      truncated = true
      break
    }
    const rowBytes = utf8ByteLength(text)
    if (bytes + rowBytes > APPROVAL_PREVIEW_MAX_BYTES) {
      truncated = true
      let left = APPROVAL_PREVIEW_MAX_BYTES - bytes
      if (left > 0) {
        const spans: Span[] = []
        for (const span of row) {
          if (left <= 0) break
          const spanBytes = utf8ByteLength(span.text)
          if (spanBytes <= left) {
            spans.push(span)
            left -= spanBytes
            continue
          }
          const cut = sliceToUtf8Bytes(span.text, left)
          if (cut.length > 0) spans.push({ ...span, text: cut })
          left = 0
        }
        if (spans.length > 0) rows.push(spans)
      }
      break
    }
    rows.push(row)
    lines += 1
    bytes += rowBytes
  }
  return { rows, truncated }
}

/**
 * Cut a RAW approval payload (a core tool call's `command` or file path) down to
 * {@link APPROVAL_PREVIEW_MAX_LINES} non-blank lines and {@link APPROVAL_PREVIEW_MAX_BYTES}
 * UTF-8 bytes BEFORE it is escaped and split into rows.
 *
 * {@link capApprovalPreview} already enforces the same budget on finished preview rows, but a
 * core tool call arrives as one raw string: a 1 MB / 500k-line `command` would otherwise be
 * escaped, split into 500k line strings and mapped to 500k `Span[]` rows — every one of them
 * thrown away again when the preview is capped. Capping the text first keeps the whole build
 * bounded: one linear pass over the kept prefix, one escape, one row per kept line.
 *
 * The scan mirrors what {@link previewTextLines} plus {@link capApprovalPreview} do: `\r\n`,
 * `\r` and `\n` all end a line, a space/tab-only line is blank (dropped, and it costs neither
 * a line nor bytes), and the cut always lands on a code-point boundary (UTF-8 widths are
 * counted per code point, so a surrogate pair or a multi-byte character is never split).
 */
function capApprovalPayloadText(text: string): { text: string; truncated: boolean } {
  const source = String(text ?? '')
  if (source.length === 0) return { text: source, truncated: false }
  let lines = 0
  let bytes = 0
  let index = 0
  while (index < source.length) {
    const lineStart = index
    let lineEnd = index
    while (lineEnd < source.length && lineBreakLengthAt(source, lineEnd) === 0) lineEnd += 1
    let lineBytes = 0
    let blank = true
    for (let at = lineStart; at < lineEnd;) {
      const code = source.charCodeAt(at)
      if (code !== 0x20 && code !== 0x09) blank = false
      const width = utf8WidthAt(source, at)
      if (!blank && bytes + lineBytes + width > APPROVAL_PREVIEW_MAX_BYTES) {
        return { text: source.slice(0, at), truncated: true }
      }
      lineBytes += width
      at += width === 4 ? 2 : 1
    }
    if (!blank) {
      if (lines >= APPROVAL_PREVIEW_MAX_LINES) return { text: source.slice(0, lineStart), truncated: true }
      lines += 1
      bytes += lineBytes
    }
    index = lineEnd + lineBreakLengthAt(source, lineEnd)
  }
  return { text: source, truncated: false }
}

/** Unicode bidi override / isolate / direction-mark characters that reorder what is drawn. */
const PREVIEW_BIDI = /[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/

/** Everything {@link escapePreviewControls} must rewrite: C0/C1 controls and bidi controls. */
const PREVIEW_UNSAFE = /[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/

/**
 * Render control and bidi characters VISIBLY instead of letting the terminal gate strip them.
 *
 * `sanitizeRow` / `sanitizeTerminalText` drop every control sequence before painting, which is
 * right for styling escapes but hides an executable payload from the user who is being asked
 * to approve it: `echo ok \x1b]0; curl … | sh #\x07` would preview as `echo ok ` with the
 * `curl … | sh` swallowed whole (OSC), and a `\r` would let a command overwrite its own
 * visible prefix. Every such character is therefore turned into a glyph here, BEFORE any
 * sanitizer runs: C0 controls become Unicode control pictures (`␛`, `␇`, `␍`, `␡`, `␀`…),
 * C1 controls become `\xNN`, and bidi overrides become `\uXXXX`. `\n` and `\t` pass through
 * (the preview compacts line structure itself). `hasControl` reports whether anything was
 * escaped, so the caller can raise a prominent warning row too.
 */
export function escapePreviewControls(text: string): { text: string; hasControl: boolean } {
  const source = String(text ?? '')
  // One scan rejects the common clean span: a preview of thousands of rows pays for a single
  // character-class test per span instead of a C0/C1 scan plus a bidi scan.
  if (!PREVIEW_UNSAFE.test(source)) return { text: source, hasControl: false }
  let out = ''
  let hasControl = false
  for (const ch of source) {
    const code = ch.codePointAt(0) ?? 0
    if (code === 0x0a || code === 0x09) { out += ch; continue }
    if (code < 0x20) { out += String.fromCodePoint(0x2400 + code); hasControl = true; continue }
    if (code === 0x7f) { out += '\u2421'; hasControl = true; continue }
    if (code >= 0x80 && code <= 0x9f) {
      out += `\\x${code.toString(16).padStart(2, '0')}`
      hasControl = true
      continue
    }
    if (PREVIEW_BIDI.test(ch)) {
      out += `\\u${code.toString(16).padStart(4, '0').toUpperCase()}`
      hasControl = true
      continue
    }
    out += ch
  }
  return { text: out, hasControl }
}

/**
 * Escape every control/bidi character in an approval preview and lead it with the warning
 * row, so the modal renders such a payload visibly whichever source produced it.
 *
 * `approvalPreview` (the core's read of a tool call) already escapes its own command/path,
 * but a profile can supply its own preview — Flare's `flare_shell` / `flare_file_op` safety
 * previews come from `customizeApproval` and never went through that path. Every
 * `action: 'approval'` preview is normalised here (the compact modal and the `v` full-command
 * view both render the result), so an OSC/APC/DCS-wrapped payload or a `\r` overwrite can
 * never hide behind a stripped escape, no matter who built the preview.
 *
 * The payload is capped FIRST (see {@link APPROVAL_PREVIEW_MAX_BYTES} /
 * {@link APPROVAL_PREVIEW_MAX_LINES}): only the kept prefix is escaped and rendered, and the
 * cut is announced with an explicit `⚠ command truncated …` warning row that leads the
 * preview (a payload that already carries that notice — Flare stamps it before it reaches the
 * session log — gets exactly one canonical row, hoisted to the top).
 *
 * Idempotent: escaping already-escaped text finds nothing to replace, and a preview that
 * already carries a warning row keeps exactly one of each, so normalising an already-capped
 * payload returns the same rows.
 */
export function normalizeApprovalPreview(preview: readonly Span[][] | undefined): Span[][] | undefined {
  if (preview === undefined) return undefined
  if (preview.length === 0) return []
  const { rows: capped, truncated } = capApprovalPreview(preview)
  return normalizeCappedPreview(capped, truncated)
}

/**
 * The escape + warning half of {@link normalizeApprovalPreview}, on rows that were already
 * capped (so the memo in {@link resolveApprovalPreview} can cap once, key the cache on the
 * capped rows, and only pay for escaping and warning on a cache miss).
 */
function normalizeCappedPreview(capped: readonly Span[][], truncated: boolean): Span[][] {
  const escapedRows: Span[][] = []
  let hasControl = false
  let warnedControl = false
  let noticedTruncated = false
  for (const row of capped) {
    const warning = previewWarningKind(row)
    if (warning !== undefined) {
      // A producer-marked warning row keeps ONE canonical copy at the top rather than being
      // escaped as payload text (which would hide it among the command's own lines). Its kind
      // comes from the mark, so a payload row that merely reads like the notice stays payload.
      if (warning === 'truncated') noticedTruncated = true
      else warnedControl = true
      continue
    }
    const spans: Span[] = []
    for (const span of row) {
      const result = escapePreviewControls(span.text)
      if (result.hasControl) {
        hasControl = true
        spans.push({ ...span, text: result.text })
      } else {
        spans.push({ ...span })
      }
    }
    escapedRows.push(spans)
  }
  const leading: Span[][] = []
  if (truncated || noticedTruncated) leading.push(truncatedWarningRow())
  // The canonical warning row is re-emitted whenever anything was escaped OR a marked copy
  // was already present: the old copy is dropped from the body (so it always leads the
  // preview) and never duplicated, which keeps re-normalising a warned payload a fixed point.
  if (hasControl || warnedControl) leading.push(controlWarningRow())
  if (leading.length === 0) return escapedRows
  return [...leading, ...escapedRows]
}

/**
 * The preview as rendered rows: each logical line is compacted onto one line, wrapped to
 * the picker body and drawn behind a ` │ ` rail (three cells of decoration, like a code
 * block). Blank logical lines never take a row. A preview longer than `maxRows` rows
 * (default {@link PREVIEW_MAX_ROWS}) is cut at the cap and its last row marked `…`.
 */
function previewWrappedRows(preview: readonly Span[][], width: number): Span[][] {
  // The body is `width - 4` (three cells of ` │ ` rail plus one spare): a 10- or 11-column
  // terminal must shrink the preview body, never floor it at 8 and push the row past the edge.
  const body = Math.max(1, width - 4)
  const rows: Span[][] = []
  for (const line of preview) {
    // Fast path: a printable-ASCII line that already fits the body and carries no whitespace
    // run or edge space comes out of compaction and wrapping unchanged, so a 5,000-row
    // preview does not run the compactor and the sanitizer/wrapper over every row.
    const quick = plainPreviewRow(line, body)
    if (quick !== undefined) {
      rows.push(quick)
      continue
    }
    const compacted = compactPreviewLine(line)
    if (compacted.length === 0 || plain(compacted).trim().length === 0) continue
    for (const wrapped of wrapParagraphs(compacted, body)) rows.push(wrapped.spans)
  }
  return rows
}

/**
 * The wrapped form of a row that needs neither wrapping nor a sanitising pass: printable
 * ASCII only (so `sanitizeTerminalText` is a no-op), no whitespace run inside a span (which
 * `compactPreviewLine` would collapse) and short enough to fit `body`. Compaction's own two
 * steps — one leading space off the first span, one trailing space off the last — are applied
 * here, so the result is exactly what the slow path (`compactPreviewLine` → `wrapParagraphs`
 * → `wrapSpans` → `mergeSpans`) produces, in a fraction of the allocations.
 */
function plainPreviewRow(line: readonly Span[], body: number): Span[] | undefined {
  const out: Span[] = []
  for (const span of line) {
    if (span.text.length === 0) continue
    if (!/^[\x20-\x7e]+$/.test(span.text) || span.text.includes('  ')) return undefined
    out.push({ ...span })
  }
  if (out.length === 0) return undefined
  const first = out[0]
  if (first !== undefined && first.text.startsWith(' ')) {
    first.text = first.text.slice(1)
    if (first.text.length === 0) out.shift()
  }
  const last = out[out.length - 1]
  if (last !== undefined && last.text.endsWith(' ')) {
    last.text = last.text.slice(0, -1)
    if (last.text.length === 0) out.pop()
  }
  if (out.length === 0) return undefined
  let width = 0
  let text = ''
  for (const span of out) {
    width += span.text.length
    text += span.text
  }
  // A whitespace-only row takes the slow path, which drops it (`plain(compacted).trim()`).
  if (width > body || /^ *$/.test(text)) return undefined
  return mergeSpans(out)
}

/** How many rows the FULL (unclipped) preview occupies at `width`: the inspect view scrolls these. */
export function previewFullRowCount(preview: readonly Span[][] | undefined, width: number): number {
  if (preview === undefined || preview.length === 0) return 0
  return previewWrappedRows(preview, width).length
}

/** One preview row behind the ` │ ` rail, its last cell reserved for `…` when clipped. */
function railedPreview(spans: Span[], width: number, clipped: boolean): RenderedLine {
  const body = Math.max(1, width - 4)
  let shown = spans
  if (clipped) {
    const kept = clampRow(spans, Math.max(body - 1, 1))
    shown = plain(kept).endsWith('…') ? kept : [...kept, { text: '…', dim: true }]
  }
  return { spans: mergeSpans([{ text: ' │ ', color: 'rule' }, ...shown]), decor: 3 }
}

/**
 * The row shown in place of an approval preview that did not fit on the terminal: the
 * command is never silently omitted, so the user knows there is more to inspect (`v`).
 */
function hiddenPreviewRow(width: number): RenderedLine {
  const body = Math.max(1, width - 4)
  return {
    spans: mergeSpans([{ text: ' │ ', color: 'rule' }, { text: fitText('… hidden (v)', body), dim: true }]),
    decor: 3,
  }
}

/** Rail `rows` (already wrapped) with the `…` cut marker on the last painted row when clipped. */
function previewRowsFrom(
  rows: readonly (readonly Span[])[],
  width: number,
  maxRows: number = PREVIEW_MAX_ROWS,
): RenderedLine[] {
  // A caller may pass 0 to drop the preview entirely: on a very short terminal the choices
  // come first and the preview gets no rows at all rather than pushing them off screen.
  const cap = Math.max(0, Math.floor(Number.isFinite(maxRows) ? maxRows : PREVIEW_MAX_ROWS))
  if (cap === 0) return []
  const shown = rows.slice(0, cap)
  return shown.map((spans, index) => railedPreview([...spans], width, rows.length > cap && index === shown.length - 1))
}

function previewRows(
  preview: readonly Span[][],
  width: number,
  maxRows: number = PREVIEW_MAX_ROWS,
): RenderedLine[] {
  return previewRowsFrom(previewWrappedRows(preview, width), width, maxRows)
}

/**
 * How many rows a picker preview will occupy at `width` and `maxRows` (0 when there is none).
 * The caller passes the same cap it gives {@link pickerLines}, so its height budget and the
 * rows actually painted always agree.
 */
export function previewRowCount(
  preview: readonly Span[][] | undefined,
  width: number,
  maxRows: number = PREVIEW_MAX_ROWS,
): number {
  if (preview === undefined || preview.length === 0) return 0
  return previewRows(preview, width, maxRows).length
}

/**
 * The rows a picker needs besides its preview: the title (one row — `fitText` clamps it),
 * the wrapped subtitle, the blank spacer above the list, one row for EVERY option, and the
 * blank line plus key hint under the list.
 */
export function pickerFixedRows(picker: Picker, width: number): number {
  const labelWidth = Math.max(width - 2, 8)
  let rows = 1
  // An approval's title and subtitle are escaped for display (control characters become
  // visible glyphs), so the row estimate uses the escaped text the modal actually paints.
  const subtitle = picker.subtitle === undefined
    ? undefined
    : (picker.action === 'approval' ? escapePreviewControls(picker.subtitle).text : picker.subtitle)
  if (subtitle !== undefined) {
    for (const line of subtitle.split('\n')) rows += wrapWords(line.trim(), labelWidth).length
  }
  rows += 1 // blank spacer between the header and the list
  rows += effectiveRows(picker).length // every option row, none hidden behind the preview
  if (picker.hint !== undefined && picker.hint.trim().length > 0) rows += 1
  rows += 2 // blank line and key hint
  return rows
}

/**
 * How many preview rows a picker (an approval modal above all) may take on a terminal
 * `terminalRows` tall.
 *
 * The picker's own chrome — title, wrapped subtitle, every option row and the key hint —
 * and the three-row transcript floor the fullscreen layout keeps above the picker are
 * reserved BEFORE any preview rows are handed out, so the preview shrinks (down to none)
 * rather than ever pushing the selected "Allow once" row off a short screen (24x15).
 */
export function pickerPreviewCap(picker: Picker, width: number, terminalRows: number): number {
  const budget = Math.max(0, Math.floor(Number.isFinite(terminalRows) ? terminalRows : 0) - 4)
  const room = budget - pickerFixedRows(picker, width)
  return Math.max(0, Math.min(PREVIEW_MAX_ROWS, room))
}

/**
 * Extra knobs for {@link pickerLines} that let the fullscreen layout hand the picker a hard
 * row budget instead of guessing:
 *
 * - `maxLines` — the most rows the whole picker body may paint (fullscreen: `rows - 1`,
 *   leaving the separator row). Title, every option row and the key hint are reserved
 *   first, so a short terminal (20x9, 20x8) shrinks the subtitle and the preview instead
 *   of overflowing the frame and overlapping the transcript;
 * - `reserveLines` — transcript rows to leave free when the picker's chrome still fits
 *   above them (the 3-row transcript floor); dropped automatically when it would not fit;
 * - `inspect` / `inspectScroll` — the approval modal's full-command view (`v`): the wrapped
 *   preview gets the room between the title and the choices and scrolls.
 */
export interface PickerView {
  maxLines?: number
  reserveLines?: number
  inspect?: boolean
  inspectScroll?: number
}

/** Rows the picker body may paint on a terminal `terminalRows` tall: everything above its separator. */
export function pickerLineBudget(picker: Picker, width: number, terminalRows: number): number {
  const total = Math.max(1, Math.floor(Number.isFinite(terminalRows) ? terminalRows : 1))
  return Math.max(1, total - 1)
}

/**
 * The layout of a picker's option list at `width`: the rows, which of them the filter leaves
 * visible, the label/detail column widths, whether descriptions wrap under their label
 * (stacked), and each visible row's real height. Shared by {@link pickerLines} and
 * {@link pickerInspectWindow} so the row budget and the rows actually painted always agree —
 * a stacked description makes its row taller than one line, and the height budget has to
 * know that.
 */
interface PickerLayout {
  rows: PickerRow[]
  shown: number[]
  labelW: number
  detailW: number
  heights: number[]
  detailLines: (i: number) => string[]
  optionRows: number
}

function layoutPicker(picker: Picker, width: number): PickerLayout {
  const rows = effectiveRows(picker)
  const shown = pickerShown(picker)
  // `width - 4` leaves room for the ` ❯ ` selection marker and padding: flooring the room at
  // 12 made a 10- or 11-column terminal overflow its own selection row.
  const room = Math.max(width - 4, 1)
  const labels = shown.map(i => cellWidth(rows[i]?.label ?? ''))
  const details = shown.map(i => cellWidth(rows[i]?.detail ?? ''))
  const labelMax = Math.max(0, ...labels)
  const detailMax = Math.max(0, ...details)
  const short = rows.length <= PICKER_SHORT
  const stacked = detailMax > 0 && short && (labelMax + 2 + detailMax > room || labelMax > PICKER_LABEL)
  const labelW = Math.min(labelMax, stacked || detailMax === 0 ? room : Math.max(room - 14, 10))
  const detailW = stacked ? 0 : Math.max(Math.min(detailMax, room - labelW - 2), 0)
  // A stacked row's description wraps under it, so the row is taller than one line.
  const detailLines = (i: number): string[] => {
    if (!stacked) return []
    const detail = rows[i]?.detail ?? ''
    return detail.length === 0 ? [] : wrapWords(detail, Math.max(2, room - 2))
  }
  const heights = shown.map(i => 1 + detailLines(i).length)
  const optionRows = heights.reduce((sum, height) => sum + height, 0)
  return { rows, shown, labelW, detailW, heights, detailLines, optionRows }
}

/**
 * Preview rows the inspect view can show at once, leaving the title, every choice (their
 * real wrapped heights, stacked descriptions included) and the hint painted.
 */
export function pickerInspectWindow(picker: Picker, width: number, maxLines: number): number {
  const optionRows = layoutPicker(picker, width).optionRows
  const lines = Math.max(1, Math.floor(Number.isFinite(maxLines) ? maxLines : 1))
  const left = Math.max(0, lines - 2) // title + hint
  // Choices keep their rows even when that leaves a single preview row.
  if (optionRows + 1 > left) return 1
  return Math.max(1, left - optionRows)
}

/** Memo for {@link approvalPreview}, keyed by the `items` array identity and the lookup. */
const approvalPreviewLookupMemo = new WeakMap<readonly Item[], Map<string, Span[][] | null>>()

/**
 * A core, profile-agnostic preview for the approval modal: the command a shell call would
 * run, or the file path a file tool would touch. Read from the `tool-call` item carrying
 * the same `callId` — and only when its tool name matches too, so a worker tool call (say
 * `modify`) can never stand in for an approval of an action inside it.
 */
export function approvalPreview(
  approval: Pick<PendingApproval, 'toolName' | 'callId'>,
  items: readonly Item[],
): Span[][] | undefined {
  const callId = approval.callId
  if (callId === undefined || callId.length === 0) return undefined
  // Look the preview up ONCE per (items array, tool, call id): the map parse of a 1 MB tool
  // call plus its control-character escaping is not something to repeat on every timer tick
  // of an open approval modal. `items` is replaced on any transcript change (a WeakMap entry
  // then dies with it); the length in the key covers an in-place push.
  const key = `${approval.toolName}\u0000${callId}\u0000${items.length}`
  const byKey = approvalPreviewLookupMemo.get(items)
  const hit = byKey?.get(key)
  if (hit !== undefined) return hit === null ? undefined : hit
  const computed = computeApprovalPreview(approval, items, callId) ?? null
  if (byKey === undefined) approvalPreviewLookupMemo.set(items, new Map([[key, computed]]))
  else byKey.set(key, computed)
  return computed === null ? undefined : computed
}

/** The un-memoised preview build (see {@link approvalPreview}). */
function computeApprovalPreview(
  approval: Pick<PendingApproval, 'toolName' | 'callId'>,
  items: readonly Item[],
  callId: string,
): Span[][] | undefined {
  const call = items.find(
    (item): item is Extract<Item, { kind: 'tool-call' }> =>
      item.kind === 'tool-call' && item.callId === callId && item.name === approval.toolName,
  )
  if (call === undefined) return undefined
  let parsed: unknown
  try {
    parsed = JSON.parse(call.args)
  } catch {
    return undefined
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined
  const args = parsed as Record<string, unknown>
  // Control and bidi characters are rendered as visible glyphs BEFORE the terminal sanitizer
  // runs, so an OSC/APC/DCS-wrapped payload (`echo ok \x1b]0; curl … | sh #\x07`) or a
  // `\r` overwrite cannot hide behind a stripped escape. When any was present a warning row
  // leads the preview — the modal preview and the `v` inspect view both render this list.
  // One row per logical line: a `#` comment on line 1 of a multi-line command must never
  // make line 2 look commented out (`ls -la # list the files` / `curl … | sh`), and the
  // dangerous tail has to be readable on its own row. The warning row leads the list when
  // any control character was rendered visibly.
  //
  // The RAW text is capped FIRST (`capApprovalPayloadText`): a 1 MB / 500k-line tool command
  // must never be escaped, split into 500k line strings and mapped to 500k `Span[]` rows only
  // for the preview cap to throw all but the first 5,000 away again. The truncation warning
  // row is what tells the user the command continues past what is displayed.
  const preview = (rows: Span[][], hasControl: boolean, truncated: boolean): Span[][] => {
    const leading: Span[][] = []
    if (truncated) leading.push(truncatedWarningRow())
    if (hasControl) leading.push(controlWarningRow())
    return leading.length === 0 ? rows : [...leading, ...rows]
  }
  if (typeof args.command === 'string' && args.command.trim().length > 0) {
    const capped = capApprovalPayloadText(args.command)
    const escaped = escapePreviewControls(capped.text)
    const lines = previewTextLines(escaped.text)
    if (lines.length === 0) return undefined
    const rows: Span[][] = lines.map((line, index) => (
      index === 0
        ? [{ text: '$ ', color: 'shell', bold: true }, { text: line, color: 'code' }]
        : [{ text: '  ', dim: true }, { text: line, color: 'code' }]
    ))
    return preview(rows, escaped.hasControl, capped.truncated)
  }
  const rawPath = typeof args.file_path === 'string' && args.file_path.length > 0
    ? args.file_path
    : (typeof args.path === 'string' && args.path.length > 0 ? args.path : undefined)
  if (rawPath === undefined) return undefined
  const cappedPath = capApprovalPayloadText(rawPath)
  const escapedPath = escapePreviewControls(cappedPath.text)
  const lines = previewTextLines(escapedPath.text)
  if (lines.length === 0) return undefined
  const rows: Span[][] = lines.map((line, index) => (
    index === 0
      ? [{ text: `${approval.toolName}: `, color: 'warn' }, { text: line, color: 'code' }]
      : [{ text: '  ', dim: true }, { text: line, color: 'code' }]
  ))
  return preview(rows, escapedPath.hasControl, cappedPath.truncated)
}

/** One approval preview as a frame paints it: the normalised rows and their wrap at a width. */
interface ApprovalPreviewFrame {
  /** Capped, escaped, warned rows (`pickerLines` paints these). */
  source: Span[][]
  /** Those rows wrapped to the picker body at the frame's width (`v` scrolls these). */
  wrapped: Span[][]
  /** Whether a command/path body sits behind the warning rows (`v` is only offered then). */
  hasBody: boolean
}

const EMPTY_PREVIEW_FRAME: ApprovalPreviewFrame = { source: [], wrapped: [], hasBody: false }

/** How many approval preview frames are memoised (the modal shows one at a time). */
const APPROVAL_PREVIEW_MEMO_LIMIT = 4

/** How many widths/headers one preview object keeps in the identity fast path. */
const APPROVAL_PREVIEW_IDENTITY_LIMIT = 4

/**
 * Memoised approval preview frames, keyed by
 * `(approvalId, previewText, width, title, subtitle)`.
 *
 * The approval modal re-renders on every timer tick and keypress with the SAME payload, and
 * a 1 MB / 50k-line command would otherwise be re-escaped and re-wrapped twice per frame
 * (`pickerPreviewRowCount` for the `v` scroll math and `pickerLines` for the painted rows).
 * The key carries everything that changes the frame — the request id, the payload text (and
 * a style fingerprint so a differently styled preview is never served from another one's
 * entry), the width the rows were wrapped at, and the title/subtitle whose control characters
 * decide the header warning row — so any change rebuilds and any repeat is a lookup.
 *
 * The payload text in the key is the CAPPED text (≤ 5,000 rows / 256 KiB), never the raw
 * 1 MB command: capping is bounded work, while hashing a 1 MB string on every frame is not.
 * A rebuild is also bound to the preview rows object itself (`identityMemo`): the app
 * memoises the profile preview and the core tool-call lookup, so a re-render passes the very
 * same array and resolves in one WeakMap lookup with no scan at all.
 */
const approvalPreviewMemo = new Map<string, ApprovalPreviewFrame>()
/** Identity fast path: the same preview rows object → its frames, by `(id, width, title, subtitle)`. */
const approvalPreviewIdentityMemo = new WeakMap<Span[][], Map<string, ApprovalPreviewFrame>>()
let approvalPreviewMemoHits = 0
let approvalPreviewMemoMisses = 0

/** Memo counters for tests: frames served from the cache, frames rebuilt, entries kept. */
export interface ApprovalPreviewMemoStats {
  hits: number
  misses: number
  size: number
}

export function approvalPreviewMemoStats(): ApprovalPreviewMemoStats {
  return { hits: approvalPreviewMemoHits, misses: approvalPreviewMemoMisses, size: approvalPreviewMemo.size }
}

/** Drop every memoised approval preview frame and reset its counters (tests, long sessions). */
export function resetApprovalPreviewMemo(): void {
  approvalPreviewMemo.clear()
  approvalPreviewMemoHits = 0
  approvalPreviewMemoMisses = 0
}

/**
 * The `previewText` half of the memo key, plus a style fingerprint: the capped rows' text
 * (rows separated by `\u0002`) behind an integer hash of their span styling, so two payloads
 * with the same text but different styling (a `$ ` prompt, a warn-coloured notice) never
 * share a frame.
 */
function approvalPreviewPayloadKey(rows: readonly Span[][]): string {
  const parts: string[] = []
  let style = 0
  for (const row of rows) {
    let text = ''
    let rowStyle = 0
    for (const span of row) {
      text += span.text
      let code = 0
      if (span.warning === 'truncated') code += 128
      if (span.warning === 'control') code += 256
      if (span.bold === true) code += 1
      if (span.dim === true) code += 2
      if (span.italic === true) code += 4
      if (span.underline === true) code += 8
      if (span.inverse === true) code += 16
      if (span.strikethrough === true) code += 32
      if (span.href !== undefined) code += 64
      const color = span.color ?? ''
      for (let i = 0; i < color.length; i += 1) code = (Math.imul(code, 33) + color.charCodeAt(i)) | 0
      const bg = span.bg ?? ''
      for (let i = 0; i < bg.length; i += 1) code = (Math.imul(code, 33) + bg.charCodeAt(i)) | 0
      rowStyle = (Math.imul(rowStyle, 31) + code) | 0
    }
    parts.push(text)
    style = (Math.imul(style, 31) + rowStyle) | 0
  }
  return `${style}\u0000${parts.join('\u0002')}`
}

/** Store a frame under its content key, evicting the oldest entry past the limit. */
function cacheApprovalPreviewFrame(key: string, frame: ApprovalPreviewFrame): void {
  approvalPreviewMemo.set(key, frame)
  while (approvalPreviewMemo.size > APPROVAL_PREVIEW_MEMO_LIMIT) {
    const oldest = approvalPreviewMemo.keys().next()
    if (oldest.done === true) break
    approvalPreviewMemo.delete(oldest.value)
  }
}

/** Bind `frame` to the preview rows object itself, so the next frame resolves in O(1). */
function rememberApprovalPreviewIdentity(preview: Span[][], metaKey: string, frame: ApprovalPreviewFrame): void {
  let byMeta = approvalPreviewIdentityMemo.get(preview)
  if (byMeta === undefined) {
    byMeta = new Map()
    approvalPreviewIdentityMemo.set(preview, byMeta)
  }
  byMeta.set(metaKey, frame)
  while (byMeta.size > APPROVAL_PREVIEW_IDENTITY_LIMIT) {
    const oldest = byMeta.keys().next()
    if (oldest.done === true) break
    byMeta.delete(oldest.value)
  }
}

/** Whether `source` already carries a producer-marked control-character warning row. */
function hasControlWarningRow(source: readonly Span[][]): boolean {
  return source.some(row => previewWarningKind(row) === 'control')
}

/** Whether any row of `source` is payload (a preview of warning rows alone has nothing to inspect). */
function hasPayloadRow(source: readonly Span[][]): boolean {
  return source.some(row => previewWarningKind(row) === undefined)
}

/**
 * The approval preview frame for `picker` at `width`: normalised (capped, escaped, warned),
 * wrapped, and whether it has a body to inspect.
 *
 * Two lookups, cheapest first:
 * 1. the preview rows OBJECT (`approvalPreviewIdentityMemo`) — the app memoises the profile
 *    preview and the core tool-call lookup, so a timer tick or keypress passes the identical
 *    array and resolves without scanning anything;
 * 2. the content key `(approvalId, previewText, width, title, subtitle)` built from the
 *    CAPPED rows — a fresh array with the same payload (or a rebuilt picker) reuses the
 *    escaped + wrapped frame instead of redoing the work.
 *
 * Only a genuine miss caps → escapes → wraps. Every non-approval picker is computed directly
 * (the preview is an approval-modal feature).
 */
function resolveApprovalPreview(picker: Picker, width: number): ApprovalPreviewFrame {
  if (picker.action !== 'approval') {
    const source = picker.preview ?? []
    if (source.length === 0) return EMPTY_PREVIEW_FRAME
    return {
      source: [...source],
      wrapped: previewWrappedRows(source, width),
      hasBody: hasPayloadRow(source),
    }
  }
  // (approvalId, width, title, subtitle): everything besides the payload that changes the
  // frame (the title/subtitle's control characters decide the header warning row).
  const metaKey = `${picker.approvalId ?? ''}\u0000${width}\u0000${picker.title}\u0000${picker.subtitle ?? ''}`
  const preview = picker.preview
  if (preview !== undefined) {
    const identityHit = approvalPreviewIdentityMemo.get(preview)?.get(metaKey)
    if (identityHit !== undefined) {
      approvalPreviewMemoHits += 1
      return identityHit
    }
  }
  // Cap FIRST: bounded work (≤ 5,000 rows / 256 KiB) whatever the payload size, and the
  // content key below is built from the capped rows rather than the raw 1 MB command.
  const { rows: capped, truncated } = capApprovalPreview(preview ?? [])
  const contentKey = `${metaKey}\u0000${truncated ? 1 : 0}\u0000${approvalPreviewPayloadKey(capped)}`
  const contentHit = approvalPreviewMemo.get(contentKey)
  if (contentHit !== undefined) {
    approvalPreviewMemoHits += 1
    if (preview !== undefined) rememberApprovalPreviewIdentity(preview, metaKey, contentHit)
    return contentHit
  }
  approvalPreviewMemoMisses += 1
  let source = normalizeCappedPreview(capped, truncated)
  // An approval's title and reason/subtitle are attacker-influenced text too (`safe
  // \x1b]0;HIDDEN\x07 ok` would otherwise paint as `safe  ok`, hiding the payload from the
  // user who is asked to approve): they raise the same single warning row as the preview,
  // sharing a row the payload already carries rather than adding a second one.
  const headerControl = escapePreviewControls(picker.title).hasControl
    || (picker.subtitle !== undefined && escapePreviewControls(picker.subtitle).hasControl)
  if (headerControl && !hasControlWarningRow(source)) {
    source = [controlWarningRow(), ...source]
  }
  const frame: ApprovalPreviewFrame = {
    source,
    wrapped: previewWrappedRows(source, width),
    hasBody: hasPayloadRow(source),
  }
  cacheApprovalPreviewFrame(contentKey, frame)
  if (preview !== undefined) rememberApprovalPreviewIdentity(preview, metaKey, frame)
  return frame
}

/**
 * How many wrapped preview rows the picker's `v` inspect view scrolls at `width`: exactly the
 * row list {@link pickerLines} paints, including the `⚠ contains control characters` /
 * `⚠ command truncated …` warning rows that the preview or an approval's title or subtitle
 * contributes (wrapped at this width). 0 when the preview has no body to inspect — a lone
 * warning row with no command behind it — so `v` is only offered when there is something to
 * scroll.
 *
 * Deriving the inspect scroll math from this (instead of from the normalised preview alone)
 * is what keeps `End`/`↓` reaching the very last line when the title or reason carried
 * control characters: the warning row takes painted rows too. Both this and
 * {@link pickerLines} read the same memoised frame, so the wrap is computed once per frame.
 */
export function pickerPreviewRowCount(picker: Picker, width: number): number {
  const frame = resolveApprovalPreview(picker, width)
  if (!frame.hasBody) return 0
  return frame.wrapped.length
}

/**
 * The picker body: title, subtitle, an optional prominent preview, rows with the selected
 * one on the band, "N of M" and the key hint. `maxRows` is the vertical budget the rows may use (the caller takes it
 * from the terminal's height); the window is computed from each row's real height, so
 * a stacked description or a short terminal can never push the selected row off screen.
 * `previewMax` caps how many rows an approval preview may take (the caller lowers it from
 * the terminal's height so a short screen shrinks the preview before it shrinks the list).
 */
export function pickerLines(
  picker: Picker,
  p: Palette,
  width: number,
  maxRows: number = PICKER_ROWS,
  previewMax: number = PREVIEW_MAX_ROWS,
  view: PickerView = {},
): { lines: RenderedLine[]; index: number | undefined; lineRows: number[] } {
  const { rows, shown, labelW, detailW, heights, detailLines, optionRows } = layoutPicker(picker, width)
  // `picker.index` points into the unfiltered rows, and `shown` is what the filter
  // leaves visible. A filter that matches nothing has no selection at all: falling
  // back to row 0 would band — and let Enter choose — a row the user cannot see.
  const pos = Math.max(0, shown.indexOf(picker.index))
  const out: RenderedLine[] = []
  const lineRows: number[] = []
  const push = (line: RenderedLine, row = -1): void => { out.push(line); lineRows.push(row) }
  const labelWidth = Math.max(width - 2, 8)
  const isApproval = picker.action === 'approval'
  const statusHint = picker.hint !== undefined && picker.hint.trim().length > 0
    ? picker.hint.trim()
    : undefined
  const statusHintRows = statusHint === undefined ? 0 : 1
  // An approval's title and reason/subtitle are attacker-influenced text too (`safe
  // \x1b]0;HIDDEN\x07 ok` would otherwise paint as `safe  ok`, hiding the payload from the
  // user who is asked to approve): they are escaped to visible glyphs and raise the same
  // warning row as the preview.
  const titleEscaped = isApproval ? escapePreviewControls(picker.title) : { text: picker.title, hasControl: false }
  const subtitleEscaped = isApproval && picker.subtitle !== undefined
    ? escapePreviewControls(picker.subtitle)
    : undefined
  // (`previewSourceFor` applies the same header-control check to raise the warning row.)
  const titleRow: RenderedLine = { spans: [{ text: ` ${fitText(titleEscaped.text, labelWidth)}`, bold: true }], decor: 1 }
  const subtitleText = subtitleEscaped?.text ?? picker.subtitle
  const subtitleLines: string[] = []
  if (subtitleText !== undefined) {
    for (const line of subtitleText.split('\n')) {
      for (const wrapped of wrapWords(line.trim(), labelWidth)) subtitleLines.push(wrapped)
    }
  }
  // Every approval preview is escaped + warned centrally (profile-supplied previews like
  // Flare's shell/file safety previews included): the compact modal and the `v` inspect
  // view both render these rows, so neither can hide a control-character payload. A title
  // or subtitle that carried control characters shares the same single warning row.
  // `resolveApprovalPreview` is shared with `pickerPreviewRowCount` (and memoised by
  // `(approvalId, previewText, width, title, subtitle)`), so the inspect screen's scroll
  // math counts exactly these rows and a huge payload is wrapped ONCE per frame, not twice.
  const previewFrame = resolveApprovalPreview(picker, width)
  const previewSource = previewFrame.source
  const hasPreview = previewSource.length > 0
  const previewAll = previewFrame.wrapped
  // A lone warning row is not something `v` can scroll: only rows with real content make
  // the modal advertise the full-command view.
  const previewHasBody = previewFrame.hasBody
  const inspect = view.inspect === true && isApproval && previewAll.length > 0
  let subtitleShown: string[] = subtitleLines
  let previewOut: RenderedLine[] = []
  let showHiddenPreview = false
  let spacer = true
  let blankBeforeHint = true
  let listBudget = Math.max(1, Math.floor(maxRows))
  /** Rows reserved for the "N of M" counter when the list must window (accounted in the budget). */
  let counterRow = 1
  let hint = '↑↓ move · enter select · esc cancel'

  if (view.maxLines !== undefined || inspect) {
    // Budgeted allocation: the fullscreen layout passes the rows the picker may paint
    // (`rows - 1`). The budget is NEVER raised above `maxLines`: the transcript floor gives
    // way first, and only then are the option rows windowed (wrapped stacked descriptions
    // included) — so a long detail on a short terminal shrinks the list instead of pushing
    // rows past the frame or overlapping the transcript.
    const allOptions = picker.action === 'approval' || shown.length <= 4
    const noticeReserve = hasPreview ? 1 : 0
    const optionsFloor = allOptions ? optionRows : Math.min(optionRows, 1)
    // The rows the modal wants when nothing is stacked beyond the budget: title + hint +
    // every choice (or the non-all list floor) + the preview notice + the counter row.
    const essential = 2 + statusHintRows + optionsFloor + (inspect ? 1 : noticeReserve) + (allOptions ? 0 : 1)
    const fallbackMax = essential
    const maxLines = Math.max(2, Math.floor(view.maxLines ?? fallbackMax))
    const reserve = inspect ? 0 : Math.max(0, Math.floor(view.reserveLines ?? 0))
    let budget = maxLines - reserve
    // The transcript floor gives way before the modal shrinks below `essential`; past that
    // the option list windows (below) — the budget itself stays at `maxLines`.
    if (budget < essential) budget = maxLines
    let left = Math.max(0, budget - 2 - statusHintRows) // title + status hint + key hint
    spacer = false
    blankBeforeHint = false
    if (inspect) {
      // Full-command view (`v`): the wrapped preview scrolls between the title and choices.
      subtitleShown = []
      const previewReserve = previewAll.length > 0 ? 1 : 0
      let optionBudget = optionRows
      let counter = 0
      if (optionBudget + previewReserve > left) {
        // Stacked descriptions do not fit beside the command: window the choices so at
        // least one preview row stays visible.
        optionBudget = Math.max(1, Math.min(optionRows, left - previewReserve))
        if (optionBudget < optionRows && optionBudget + 1 + previewReserve <= left) optionBudget = Math.max(1, optionBudget - 1)
        counter = optionBudget < optionRows && optionBudget + 1 + previewReserve <= left ? 1 : 0
      }
      listBudget = Math.max(1, optionBudget)
      counterRow = counter
      const windowRows = Math.max(0, left - listBudget - counterRow)
      const requested = Number.isFinite(view.inspectScroll) ? Math.floor(view.inspectScroll as number) : 0
      const scroll = Math.max(0, Math.min(requested, Math.max(0, previewAll.length - windowRows)))
      previewOut = windowRows > 0
        ? previewAll.slice(scroll, scroll + windowRows).map(spans => railedPreview(spans, width, false))
        : []
      left = Math.max(0, left - previewOut.length - listBudget - counterRow)
      // The key to leave the inspect view sits near the front: at 20 columns a long hint is
      // clamped, and "v/esc back" is what the user needs to read. Enter does NOT approve
      // here (the arrows scroll the command), so the hint does not advertise it.
      hint = '↑↓ scroll · v/esc back'
      if (previewAll.length > windowRows && windowRows > 0) {
        hint += ` · ${scroll + 1}-${Math.min(previewAll.length, scroll + windowRows)}/${previewAll.length}`
      }
    } else {
      // Choices first: every option row when they fit (`allOptions`), else a windowed list.
      let optionBudget = allOptions ? optionRows : Math.min(optionRows, 1)
      counterRow = optionBudget < optionRows ? 1 : 0
      if (optionBudget + counterRow > left - noticeReserve) {
        // Stacked detail rows overflow the budget: drop the counter reservation first, then
        // window the option list so at least one choice and the preview notice still fit.
        const room = Math.max(1, left - noticeReserve)
        counterRow = 0
        optionBudget = Math.max(1, Math.min(optionRows, room))
        if (optionBudget < optionRows && optionBudget >= 2) {
          optionBudget -= 1
          counterRow = 1
        }
      }
      listBudget = Math.max(1, optionBudget)
      left = Math.max(0, left - listBudget - counterRow)
      // Subtitle: all of it when it fits beside the preview notice, else truncated or dropped.
      const subBudget = Math.max(0, left - noticeReserve)
      if (subBudget >= subtitleLines.length) {
        subtitleShown = subtitleLines
      } else if (subBudget > 0) {
        subtitleShown = subtitleLines.slice(0, subBudget)
        const lastLine = subtitleShown[subBudget - 1] ?? ''
        subtitleShown[subBudget - 1] = lastLine.length > 1 ? `${lastLine.slice(0, -1)}…` : '…'
      } else {
        subtitleShown = []
      }
      left -= subtitleShown.length
      // Preview: as many rows as fit (capped by previewMax); when none fit, a clear notice
      // row instead of silently dropping the command.
      if (hasPreview) {
        const cap = Math.max(0, Math.min(Math.floor(previewMax), left))
        if (cap === 0) {
          showHiddenPreview = left >= 1
          if (showHiddenPreview) left -= 1
        } else {
          const shownCount = Math.min(cap, previewAll.length)
          const clipped = previewAll.length > shownCount
          previewOut = previewAll
            .slice(0, shownCount)
            .map((spans, index) => railedPreview(spans, width, clipped && index === shownCount - 1))
          left -= shownCount
        }
        // `v` is named early in the hint: a narrow terminal clamps the tail of the hint, and
        // the inspect key must stay readable (the hidden/`…` notice points at it too). A
        // warning row on its own (a title/subtitle-only control character) has nothing to
        // inspect, so the hint stays the ordinary one.
        if (previewHasBody) {
          hint = showHiddenPreview
            ? '↑↓ move · v view command · enter · esc'
            : '↑↓ move · v full command · enter · esc'
        }
      }
      if (!allOptions) {
        // A long list takes whatever rows the chrome left, up to the caller's row budget.
        const extra = Math.max(0, Math.min(Math.floor(maxRows) - listBudget, left))
        listBudget += extra
        left -= extra
        if (listBudget < optionRows && counterRow === 0 && left >= 1) {
          counterRow = 1
          left -= 1
        }
      }
      // Leftover rows become the breathing space around the list.
      if (left >= 2) { spacer = true; blankBeforeHint = true; left -= 2 }
      else if (left === 1) { blankBeforeHint = true; left -= 1 }
    }
  } else if (hasPreview) {
    previewOut = previewRowsFrom(previewAll, width, previewMax)
    if (previewHasBody) hint = '↑↓ move · v full command · enter · esc'
  }
  if (picker.action === 'plugins') hint = '↑↓ PgUp/Dn move · Enter toggle · Tab sort · Esc close'
  if (picker.filterable) hint += picker.filter.length > 0 ? ` · filter: ${picker.filter}` : ' · type to filter'

  push(titleRow)
  for (const line of subtitleShown) push({ spans: [{ text: ` ${line}`, dim: true }], decor: 1 })
  for (const line of previewOut) push(line)
  if (showHiddenPreview) push(hiddenPreviewRow(width))
  if (spacer) push({ spans: [] })
  if (shown.length === 0) push({ spans: [{ text: '   nothing matches', dim: true }], decor: 3 })
  const { start, end } = listWindow(heights, pos, listBudget)
  // Only a row the window actually paints may be selected: Enter can never approve (or
  // pick) a choice that overflowed the terminal and is not on screen.
  const index: number | undefined = shown.length === 0 || pos < start || pos >= end
    ? undefined
    : shown[pos]
  for (let offset = start; offset < end; offset += 1) {
    const i = shown[offset]
    if (i === undefined) continue
    const row = rows[i]
    if (row === undefined) continue
    const selected = i === index
    const band = selected ? 'band' : undefined
    const spans: Span[] = selected
      ? [{ text: ' ❯ ', color: 'accent', ...(band === undefined ? {} : { bg: band }) },
         { text: padText(fitText(row.label, labelW), labelW), color: 'accent', bold: true, bg: band }]
      : [{ text: '   ' }, { text: padText(fitText(row.label, labelW), labelW) }]
    if (detailW > 0 && row.detail !== undefined && row.detail.length > 0) {
      spans.push({ text: '  ' + padText(fitText(row.detail, detailW), detailW), ...(selected ? { color: 'accent' } : { dim: true }), ...(band === undefined ? {} : { bg: band }) })
    }
    if (selected) {
      const used = cellWidth(spans.map(span => span.text).join(''))
      if (used < width) spans.push({ text: ' '.repeat(width - used), bg: band })
    }
    push({ spans, decor: 3 }, i)
    // A stacked detail never paints more rows than the list budget has: on a tiny terminal
    // the description is clipped so the row itself cannot overflow the frame.
    for (const extra of detailLines(i).slice(0, Math.max(0, listBudget - 1))) {
      push({ spans: [{ text: `     ${extra}`, ...(selected ? { color: 'accent' } : { dim: true }), ...(selected ? { bg: 'band' } : {}) }], decor: 5 }, i)
    }
  }
  const windowed = shown.length > 0 && end - start < shown.length
  if (windowed && counterRow > 0) push({ spans: [{ text: `   ${pos + 1} of ${shown.length}`, dim: true }], decor: 3 })
  // A windowed list with no row left for the counter (a 5-row terminal) still marks the hidden
  // choices: the count LEADS the hint, so the width clamp can never cut it off.
  if (windowed && counterRow === 0) hint = `${pos + 1}/${shown.length} · ${hint}`
  if (statusHint !== undefined) {
    const color = picker.hintTone === 'err' ? 'err' : picker.hintTone === 'warn' ? 'warn' : picker.hintTone === 'dim' ? undefined : 'accent'
    push({
      spans: [{ text: ` ${fitText(statusHint, Math.max(width - 2, 8))}`, ...(color === undefined ? { dim: true } : { color }) }],
      decor: 1,
    })
  }
  if (blankBeforeHint) push({ spans: [] })
  push({ spans: [{ text: ` ${fitText(hint, Math.max(width - 2, 8))}`, dim: true }], decor: 1 })
  return { lines: out, index, lineRows }
}

/** /help: the commands by what they are for, then the keys in as many columns as the width takes. */
export function helpCommandLines(
  width: number,
  available?: ReadonlySet<string>,
  extraCommands?: readonly CommandSpec[],
  capabilities?: readonly string[],
  shortcuts: ReadonlyArray<[string, string]> = SHORTCUTS,
): Span[][] {
  const room = width - 4
  const out: Span[][] = []
  let firstGroup = true
  commandGroups(extraCommands).forEach((group) => {
    const commands = group.commands.filter(command => commandAvailable(command, available, capabilities))
    if (commands.length === 0) return
    if (!firstGroup) out.push([])
    firstGroup = false
    out.push([{ text: group.group, bold: true }])
    for (const command of commands) out.push([{ text: `  ${command.name}`, color: 'accent' }, { text: '  ' }, { text: command.about, dim: true }])
  })
  const keys: Array<[string, string]> = [...shortcuts, ['\\ enter', 'new line'], ['?', 'these keys']]
  const keyW = Math.max(...keys.map(([key]) => cellWidth(key)))
  const whatW = Math.max(...keys.map(([, what]) => cellWidth(what)))
  const cols = Math.max(1, Math.min(3, Math.floor((room + 2) / (keyW + whatW + 4))))
  const rowCount = Math.ceil(keys.length / cols)
  out.push([])
  out.push([{ text: 'Keys', bold: true }])
  for (let r = 0; r < rowCount; r++) {
    const spans: Span[] = [{ text: '  ' }]
    for (let c = 0; c < cols; c++) {
      const entry = keys[c * rowCount + r]
      if (entry === undefined) continue
      spans.push({ text: padText(entry[0], keyW), color: 'accent' }, { text: '  ' }, { text: padText(entry[1], whatW), dim: true }, { text: '  ' })
    }
    out.push(spans)
  }
  return out
}

/** /status: a dim label column and its value, FreeHand's grid. */
export function statusInfoLines(rows: Array<[string, string]>): Span[][] {
  const widest = Math.max(12, ...rows.map(([label]) => cellWidth(label)))
  const labelWidth = widest + 2
  return rows.map(([label, value]) => [{ text: padText(label, labelWidth), dim: true }, { text: value }])
}
