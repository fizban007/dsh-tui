import React, { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { writeFileSync } from 'node:fs'
import { Box, Static, Text, useApp, useInput, usePaste, useStdin, useStdout } from 'ink'
import { menuMatches, mergeProfileCommands, parseSlash, resolveCommand, isNativeCommand, type CommandSpec } from '../core/commands.js'
import { doctorCardLines, runDoctor as defaultRunDoctor, type DoctorReport } from '../commands/doctor.js'
import {
  BRIDGE_METHODS, type UiControlInsertRequest, type UiControlModalKind,
  type UiControlResponse, type UiControlStatusResponse,
} from '../core/bridge-contract.js'
import { parseUiControlRequest } from '../core/ui-control.js'
import type { PluginMutationResult, PluginsListResult } from '../bridge/plugins.js'
import {
  PLUGIN_PICKER_VALUES, PLUGIN_RESTART_REMINDER, nextPluginSortMode, parsePluginPickerValue,
  isBundleAvailable, pluginBusyHint, pluginDisableConfirm, pluginDisplayId, pluginFailureHint, pluginLockedHint,
  pluginMutationHint, pluginNotInstalledHint, pluginPickerRows, pluginPickerValueForPlugin,
  pluginReconnectNotice, pluginReadOnlyHint, pluginSortLabel, pluginsPickerSubtitle, sanitizePluginText,
  type PluginHint, type PluginSortMode,
} from '../core/plugins-ui.js'
import { contextRows, type SessionContextReport } from '../core/context.js'
import { assistantReplyText } from '../core/copy.js'
import { activeMention, listWorkspaceFiles, rankFileCandidates, type FileCandidate, type MentionToken } from '../core/files.js'
import { editInExternalEditor } from '../core/editor.js'
import {
  MAX_ATTACHED_IMAGES, formatImageBadge, isImagePath, loadImageFile, resolveDroppedImagePath,
  type InlineImage, type PromptImage,
} from '../core/images.js'
import { readClipboardImageAsync } from '../core/clipboard.js'
import { defaultExportFilename, exportSessionMarkdown, writeSessionExport } from '../core/export.js'
import {
  DEFAULT_NOTIFY_MODE, NOTIFY_MODES, NotificationTracker, emitTerminalNotification,
  resolveNotifyProtocol, type NotifyEmitOptions, type NotifyMode, type TerminalNotification,
} from '../core/notify.js'
import {
  allocatePasteId, attachedImagesInDraft, countPasteLines, deleteBackwardWithComposerPills,
  deleteForwardWithComposerPills, expandPastePills, formatImagePill, formatPastePill,
  highestImageIdIn, highestPasteIdIn, isPasteId, nextCursorWithImagePills, nextPasteIdAfter,
  moveWordBackwardWithImagePills, moveWordForwardWithImagePills, prevCursorWithImagePills,
  pruneUnusedImages, pruneUnusedPills, reconcilePastePills,
  segmentTextWithComposerPills, shouldFoldPaste, stripImagePills,
} from '../core/paste.js'
import { runLocalShell, type LocalShellResult } from '../core/shell.js'
import { readWorkingTreeDiff, type WorkingTreeDiffOk } from '../core/gitDiff.js'
import { buildDiffOverlayLines, diffOverlayFooter, diffOverlayHeader, DIFF_TABS, type DiffLayout, type DiffTab } from './diff.js'
import {
  applyProfileOverlayKeyResult, clampOverlayScroll, clampProfileOverlayAutoRefreshMs,
  normalizeProfileOverlayKey, overlayMaxScroll as maxOverlayScroll, profileOverlayFooter,
  profileOverlayHeader, profileOverlayTabIndex, profileOverlayTabLines,
} from './profile-overlay.js'
import { appendHistory, loadHistory } from '../state/history.js'
import { updatePreferences, type ThemePreference, type TuiPreferences } from '../state/preferences.js'
import {
  DraftUndoStack, deleteBackward, deleteWordBackward, deleteWordForward, insertText, killToEndOfLine,
  lineEnd, lineStart, moveCursorDown, moveCursorUp,
  normalizePaste, restoreStashedAfterSubmit, stashOrSwapDraft,
  type DraftSnapshot,
} from '../core/input.js'
import {
  buildLogLinesSplit, cellWidth, createLogRenderCache, mutableTailStart, sanitizeRow, sanitizeRowCached, sliceViewport, wrapParagraphs,
  type ClickTarget, type LogRenderCache, type RenderedLine, type Span,
} from './lines.js'
import type { Item, SessionState } from '../core/session.js'
import {
  activityLines, approvalPreview, effectiveRows, fileMenuLines, footerLine, helpCommandLines, helpGridLines,
  menuLines, pickerInspectWindow, pickerLineBudget, pickerLines, pickerPreviewRowCount, popupWindow,
  pickerShown, PREVIEW_MAX_ROWS,
  profileShortcuts, queuedPromptLines, statusInfoLines, type Picker, type PickerRow, type PickerView,
} from './chrome.js'
import { applyRail, computeRail, railColumns, railEligible, RAIL_WIDTH } from './rail.js'
import { findMatches, highlightMatches, searchBarLine, type SearchMatch } from './search.js'
import type {
  ApprovalCustomization, EscapeResult, ProfileController, ProfileExtension, ProfileOverlayKeyResult,
  ProfileOverlaySpec,
} from '../profiles/types.js'
import {
  applySelection, decorWidth, lineRangeAt, lineText, selectionFromPoints, selectionText, wordRangeAt,
  type SelectionPoint, type TextSelection,
} from './selection.js'
import {
  BANNER_STYLES, BUILTIN_THEMES, DENSITY_STYLES, FOOTER_STYLES, TIMELINE_RAIL_MODES,
  TURN_RAIL_STYLES, detectTheme, envThemeOverride, findTheme, resolveThemeEntry, turnRailById,
  type AutoThemePair, type BannerStyle, type DensityStyle, type FooterStyle, type Palette, type ThemeMeta,
  type ThemeName, type TimelineRailMode, type TurnRail, type TurnRailStyle,
} from './theme.js'
import { fitText, formatOsc8, hyperlinksSupported, safeHref } from './text.js'
import { isTuiExiting } from './shutdown.js'
import { isLeftButton, isMotion, parseMouseChunk, wheelDirection, type SgrMouseEvent } from './mouse.js'
import { shortSessionId, type ApprovalOutcome, type PendingQuestion, type QuestionAnswer, type QuestionItem, type SessionController, type ThinkingMode, type UiControlHandler } from './controller.js'
import {
  lookupResumeSessionId, mergeSessionSearchRows, orderSessionsByLineage, RESUME_SCAN_LIMIT,
  sessionForkOfTag, sessionSearchQueryFromFilter, SESSION_SEARCH_DEFAULT_LIMIT,
  type SessionSearchHit, type SessionSearchResult,
} from '../core/sessions.js'
import type { SessionSummary } from '../types.js'
import {
  createUiStore, type ApprovalInspect, type BottomPanel, type PickerInstance, type QuestionFlow,
  type RewindChoice, type UiPrefsState, type UiStore,
} from './ui-store.js'

/** Debounce before a session-picker filter asks the bridge's full-text index. */
const SESSION_SEARCH_DEBOUNCE_MS = 150
/** One bounded retry when the host reports an index still building. */
const SESSION_SEARCH_RETRY_MS = 400

function typeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** Local display state owned by the `/plugins` picker (collapsed core, restart banner, hint). */
interface PluginsUiState {
  showCore: boolean
  restartPending: boolean
  sort: PluginSortMode
  hint?: PluginHint
}

/** The `/diff` overlay's open data and view state. */
interface DiffOverlayState {
  data: WorkingTreeDiffOk
  tab: DiffTab
  scroll: number
  layout: DiffLayout
}

/** A generic profile-owned overlay (`openOverlay`) and its live tab/scroll state. */
interface ProfileOverlayState {
  spec: ProfileOverlaySpec
  tabIndex: number
  scroll: number
}

/** Whether two draft image maps hold the same image objects under the same ids. */
function sameImageMap(
  a: ReadonlyMap<number, InlineImage> | undefined,
  b: ReadonlyMap<number, InlineImage> | undefined,
): boolean {
  if (a === b) return true
  if (a === undefined || b === undefined) return false
  if (a.size !== b.size) return false
  for (const [id, image] of a) if (b.get(id) !== image) return false
  return true
}

/** The attached images referenced by a draft's active `[Image #N]` tokens, in order. */
function promptImagesInDraft(text: string, store: ReadonlyMap<number, InlineImage>): PromptImage[] {
  return attachedImagesInDraft(text, store).map(entry => ({ ...entry.image, id: entry.id }))
}

/** Drop a leading quoted path from an image-load failure so the footer notice fits. */
function conciseImageLoadMessage(message: string): string {
  return message.replace(/^"(?:\\.|[^"\\])*" /, '')
}

export function resolveColor(palette: Palette, value: string | undefined): string | undefined {
  // `''` is the terminal-native (`ansi`) palette's way of saying "terminal default": a span
  // that names a token resolving to `''` (or carries an empty colour already) paints no
  // colour attribute at all, instead of `color=""`.
  if (value === undefined) return undefined
  const resolved = (palette as unknown as Record<string, string>)[value] ?? value
  return resolved === '' ? undefined : resolved
}

/**
 * The preference a frame paints with: a `/theme` picker's live preview only applies while
 * that picker actually owns the screen, so a modal preempting it (an approval request)
 * paints the committed palette instead of an uncommitted highlight.
 */
export function effectiveThemePreference(
  previewActive: boolean,
  previewTheme: ThemePreference | undefined,
  themePref: ThemePreference,
): ThemePreference {
  return previewActive ? (previewTheme ?? themePref) : themePref
}

/** The next value of a fixed enum layout knob (wraps around from the last value). */
function cycleValue<T extends string>(values: readonly T[], current: T): T {
  const index = values.indexOf(current)
  return values[(index + 1) % values.length] ?? values[0]!
}

/** The `/config` Notifications row description: effective protocol plus a short purpose. */
function notifyModeDetail(mode: NotifyMode, env: NodeJS.ProcessEnv): string {
  switch (mode) {
    case 'auto': return `auto (${resolveNotifyProtocol('auto', env)}) · turn done, approvals, input`
    case 'off': return 'off · silent'
    case 'bel': return 'bel · terminal bell'
    case 'osc9': return 'osc9 · OSC 9'
    case 'osc777': return 'osc777 · OSC 777 notify'
  }
}

/** The default theme registry and `auto` pairing when the caller supplies no config.toml. */
const DEFAULT_THEME_REGISTRY: readonly ThemeMeta[] = BUILTIN_THEMES
const DEFAULT_AUTO_PAIR: AutoThemePair = {}

/**
 * Paint one row. Hyperlinks are the only escape bytes this component ever adds, and they
 * are added here — after sanitization — from the structural `span.href` alone, and only
 * when the terminal is known to support OSC 8 and the target passes `safeHref` again. The
 * span's own text is never rewritten, so `plain()` and drag-copy stay OSC-free.
 */
function SpanLine({ line, palette, linksEnabled }: {
  line: RenderedLine
  palette: Palette
  linksEnabled: boolean
}): React.ReactElement {
  if (line.spans.length === 0) return <Text> </Text>
  return (
    <Text>
      {line.spans.map((span: Span, index: number) => {
        const href = linksEnabled ? safeHref(span.href) : undefined
        return (
          <Text
            key={index}
            color={resolveColor(palette, span.color)}
            backgroundColor={resolveColor(palette, span.bg)}
            dimColor={span.dim === true}
            bold={span.bold === true}
            italic={span.italic === true}
            underline={span.underline === true}
            inverse={span.inverse === true}
            strikethrough={span.strikethrough === true}
          >
            {href === undefined ? span.text : formatOsc8(span.text, href)}
          </Text>
        )
      })}
    </Text>
  )
}

/**
 * The last gate before Ink: every row this component paints — transcript, streaming tail,
 * picker, activity line, input and footer — is sanitized and clamped to the terminal width.
 * Fullscreen paints exactly `viewportHeight` rows, so a row carrying a `\n` (or an escape
 * sequence that moves the cursor) would corrupt every row above it.
 */
export function safeRows(lines: RenderedLine[], width: number): RenderedLine[] {
  // Memoised per row object: `LogRenderCache` hands the same `RenderedLine`s back every
  // frame, so an unchanged row is a `WeakMap` hit rather than a re-sanitize.
  return lines.map(line => sanitizeRowCached(line, width))
}

/**
 * The inline-only views — `<Static>`'s committed rows and the live tail above the activity
 * line. Fullscreen paints its viewport from `logLines` instead, so neither array is
 * sanitized there: doing it unconditionally cost ~66 ms per 50 ms activity tick on a
 * 17k-row transcript and defeated `LogRenderCache` entirely.
 */
export function inlineView(fullscreen: boolean, lines: RenderedLine[], width: number): RenderedLine[] {
  return fullscreen ? [] : safeRows(lines, width)
}

/**
 * The most rows the composer may occupy. A longer draft scrolls inside this window, so a
 * long prompt never takes the whole frame from the transcript (review S13).
 */
const MAX_COMPOSER_ROWS = 6

/**
 * Transcript rows the frame keeps for the transcript when it has room for them: the composer
 * shrinks its window (down to one row) before the transcript is pushed off the frame.
 */
const MIN_TRANSCRIPT_ROWS = 3

/**
 * The terminal's current size, read from the stdout stream itself.
 *
 * The first paint used a hardcoded 100x30, so a narrower terminal painted its first frame
 * wrapped at 100 columns and Ink's `<Static>` printed those rows for good; the resize that
 * followed wrapped the same rows again and re-emitted settled content (review S11). The
 * stream's own dimensions are known before the first render, so the first paint is already
 * at the terminal's real width.
 */
function streamDims(stream: unknown): { cols: number; rows: number } {
  const out = stream as { columns?: unknown; rows?: unknown } | undefined
  const columns = typeof out?.columns === 'number' && out.columns > 0 ? out.columns : undefined
  const rows = typeof out?.rows === 'number' && out.rows > 0 ? out.rows : undefined
  if (columns !== undefined && rows !== undefined) return { cols: columns, rows }
  const proc = process.stdout as unknown as { columns?: number; rows?: number }
  return {
    cols: columns ?? (typeof proc.columns === 'number' && proc.columns > 0 ? proc.columns : 100),
    rows: rows ?? (typeof proc.rows === 'number' && proc.rows > 0 ? proc.rows : 30),
  }
}

/**
 * What has already been handed to Ink's `<Static>` for one session.
 *
 * `<Static>` prints each row of its `items` array once and keeps an internal index of how
 * many it printed; it can never take a row back. The feed is therefore **append-only**: rows
 * already emitted stay exactly as printed, and a render only appends rows for transcript
 * items that settled since. Rewrapping the committed rows on a resize used to grow the array
 * and make `<Static>` print its tail again — a settled answer's end marker appeared twice
 * (review S11).
 */
interface StaticFeed {
  sessionId: string
  /**
   * The content width {@link prefixRows} was measured at. {@link rows} itself holds rows
   * wrapped at whatever width each commit happened at — a resize between commits leaves the
   * printed rows at their old wrap, so their count is not a position in a row list laid out
   * at the current width.
   */
  width: number
  /**
   * The layout the printed items' rows were measured through:
   * `${contentWidth}:${rail.id}:${banner}:${density}`. A change to the terminal width or
   * to the rail, banner or density knobs mid-session re-measures {@link prefixRows} at the
   * new layout instead of trusting a stale row count.
   */
  layoutKey: string
  /**
   * The row-height state the printed items were measured under: the reasoning mode
   * (`Ctrl+T` toggles `full` <-> `titles`), the expanded-tools flag and the three fold maps.
   * Any of these changes how tall an already-printed item renders, so a mismatch re-measures
   * {@link prefixRows} at the current state instead of trusting a stale row count
   * (v0.6.3 review M01). The fold maps are compared by reference: every toggle replaces the
   * map it touches, so an unchanged map is an O(1) identity test.
   */
  thinking: ThinkingMode
  expanded: boolean
  reasoningFolds: ReadonlyMap<number, boolean>
  toolFolds: ReadonlyMap<string, boolean>
  turnFolds: ReadonlyMap<number, boolean>
  /** How many leading transcript items have been printed. */
  items: number
  /**
   * How many rows the printed items occupy when wrapped at {@link width}: the index into a
   * committed row list built at that width where the items not yet printed start.
   *
   * Kept separately from `rows.length` because the two differ the moment the terminal
   * resizes between commits: narrowing adds rows to the layout of the printed items while
   * the already-emitted rows keep their old count, widening removes them (re-audit M04).
   */
  prefixRows: number
  /** Those items, so a replaced or replayed transcript starts a fresh feed. */
  refs: Item[]
  /** The append-only row list `<Static>` is given. */
  rows: RenderedLine[]
  /** Bumped when the feed is reset, so `<Static>` remounts with a fresh printed-row index. */
  generation: number
}

/**
 * A terminal's late answer to the startup OSC 11 / DA1 probe: a very slow terminal can
 * reply after the 400 ms window closed, and those bytes then reach Ink's input as plain
 * text. Strip them (complete reply — `rgb:` or urxvt's `rgba:` with its alpha channel — or
 * the printable residue `11;rgb:…` when the ESC was eaten by the key parser) so they never
 * end up in the prompt draft.
 */
const LATE_TERMINAL_REPLY = new RegExp(
  [
    '\\x1b\\]11;rgba?:[0-9a-fA-F]{1,4}(?:/[0-9a-fA-F]{1,4}){2,3}(?:\\x07|\\x1b\\\\)?',
    '\\x1b\\]11;[^\\x07\\x1b]*(?:\\x07|\\x1b\\\\)',
    '\\x1b\\[\\?[0-9;]*c',
    // The same replies with their ESC swallowed by the key parser.
    '11;rgba?:[0-9a-fA-F]{1,4}(?:/[0-9a-fA-F]{1,4}){2,3}(?:\\x07|\\x1b\\\\)?',
    '\\[\\?[0-9;]+c',
  ].join('|'),
  'g',
)

/**
 * How long after mount a stray OSC 11 / DA1 reply is still treated as the terminal's
 * answer to the startup probe. Later text that merely looks like a reply (`grep "[?1c" f;
 * echo 11;rgb:ab/cd/ef`) is ordinary typing and must pass through untouched.
 */
const LATE_REPLY_WINDOW_MS = 2000

/**
 * One whole input chunk that is nothing but an ESC-stripped OSC 11 RGB(A) reply.
 *
 * Ink's key parser eats the leading `ESC ]` of a terminal reply before handing the rest to
 * the input handler, so a very slow terminal answering the startup probe long after the
 * 2 s window delivers `11;rgb:1e1e/1e1e/1e1e` (or urxvt's `11;rgba:…/…`) as if it were
 * typed. Anchored on both ends so ordinary typing that merely mentions such text
 * (`grep "[?1c" f; echo 11;rgb:ab/cd/ef`) is never rewritten.
 */
const BARE_OSC11_REPLY = /^11;rgba?:[0-9a-fA-F]{1,4}(?:\/[0-9a-fA-F]{1,4}){2,3}(?:\x07|\x1b\\)?$/

/**
 * Remove stray late OSC 11 / DA1 reply fragments from terminal input text.
 *
 * With `withinWindow` false (typing long after the probe) only an unmistakable terminal
 * reply is stripped: a chunk starting with the OSC introducer `ESC ]11;`, or one that is in
 * its entirety the ESC-stripped `11;rgb:<r>/<g>/<b>` form Ink's parser produces. Anything
 * else is returned verbatim so ordinary input can never be rewritten.
 */
export function stripLateTerminalReplies(text: string, withinWindow = true): string {
  if (text.length === 0) return text
  if (!withinWindow) {
    if (text.startsWith('\x1b]11;')) return text.replace(LATE_TERMINAL_REPLY, '')
    // A late reply whose `ESC ]` Ink swallowed arrives as a whole chunk of bare reply
    // syntax; a user typing that text key by key delivers it one character at a time, so
    // only the complete, anchored reply ever matches here.
    return BARE_OSC11_REPLY.test(text) ? '' : text
  }
  const out = text.replace(LATE_TERMINAL_REPLY, '')
  return out === text ? text : out
}

function effortLabel(effort: string, offered: string[]): string {
  if (effort === 'none') return 'off'
  return offered.length === 2 && offered[0] === 'none' && offered[1] === 'high' && effort === 'high' ? 'on' : effort
}

interface SelectionGesture {
  anchor: SelectionPoint
  focus: SelectionPoint
  granularity: 'char' | 'word' | 'line'
  initial?: { start: SelectionPoint; end: SelectionPoint }
  moved: boolean
  pressX: number
  pressY: number
}

interface TextClickState { time: number; row: number; wordStart: number; wordEnd: number; count: number }

/**
 * A composer popup row the mouse button went down on — the `/` command menu or the `@` file
 * menu — recorded with the exact target it stood for and the state of the popup it was
 * painted in.
 *
 * The release used to commit `menu[hit.index]` out of whatever list was current then, so a
 * query typed while the button was held (or a view that took the bottom rows over) ran a
 * command the user never pressed on (re-audit R03, re-audit R04). Both the identity — the
 * command name, or the file path — and the signature have to still match at release.
 */
interface PopupPress {
  x: number
  y: number
  /** Which popup the pressed row belonged to. */
  kind: 'menu' | 'mention'
  /** The row's index in that popup's list. */
  index: number
  /** What the row stood for: a command name (`/rewind`) or a workspace-relative file path. */
  identity: string
  /** The painted popup state when the press landed: view, layout, draft, caret and rows. */
  signature: string
}

// `BottomPanel`, `PickerInstance` and `QuestionFlow` come from `./ui-store.js`.

const THINKING_ABOUT: Record<ThinkingMode, string> = {
  titles: 'folded to “Thought (N lines)” (the default; click or Ctrl-T to expand)',
  full: 'each step’s whole reasoning shown',
  off: 'nothing anywhere',
}

const QUESTION_DONE = 'question:done'

/** Two Esc presses this close together, on an idle empty prompt, open the rewind picker. */
const DOUBLE_ESC_MS = 500

/** Terminal mouse reporting: click/drag (1000), drag motion (1002), SGR coordinates (1006). */
const MOUSE_TRACKING_ON = '\x1b[?1000h\x1b[?1002h\x1b[?1006h'
const MOUSE_TRACKING_OFF = '\x1b[?1006l\x1b[?1002l\x1b[?1000l'
/** Bracketed paste: an external editor (Ctrl+G) must own the terminal without it. */
const PASTE_MODE_ON = '\x1b[?2004h'
const PASTE_MODE_OFF = '\x1b[?2004l'
/** Leaving the alternate screen for the editor, and re-entering it with a cleared screen. */
const EDITOR_LEAVE_SCREEN = '\x1b[?1049l\x1b[?25h'
const EDITOR_ENTER_SCREEN = '\x1b[?1049h\x1b[2J\x1b[H'

function whenLabel(ms: number): string {
  const diff = Date.now() - ms
  if (!Number.isFinite(diff) || diff < 45_000) return 'just now'
  const minutes = Math.floor(diff / 60_000)
  if (minutes < 60) return `${minutes}m ago`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return `${hours}h ago`
  const days = Math.floor(hours / 24)
  if (days < 30) return `${days}d ago`
  return new Date(ms).toISOString().slice(0, 10)
}

function questionRows(question: QuestionItem, checked: string[]): PickerRow[] {
  const multi = question.multiSelect === true
  const rows: PickerRow[] = (question.options ?? []).map(option => ({
    label: multi ? `${checked.includes(option.label) ? '✓' : ' '} ${option.label}` : option.label,
    ...(option.description === undefined ? {} : { detail: option.description }),
    value: option.label,
  }))
  if (multi) {
    rows.push({
      label: 'Done',
      detail: checked.length === 0 ? 'nothing selected' : `${checked.length} selected`,
      value: QUESTION_DONE,
    })
  }
  return rows
}

function questionPicker(question: QuestionItem, index: number, total: number, checked: string[]): Picker {
  const multi = question.multiSelect === true
  const options = question.options ?? []
  const subtitle: string[] = []
  if (question.question.length > 0) subtitle.push(question.question)
  if (question.detail !== undefined) subtitle.push(question.detail)
  if (multi) subtitle.push('select all that apply · space or enter toggles · Done confirms')
  else if (options.length === 0) subtitle.push('type your answer, then enter')
  else subtitle.push('type to filter or write another answer')
  return {
    action: 'question',
    title: question.header ?? (total > 1 ? `Question ${index + 1} of ${total}` : 'Question'),
    subtitle: subtitle.join('\n'),
    rows: questionRows(question, checked),
    index: 0,
    filter: '',
    filterable: !multi,
    allowTyped: !multi,
  }
}

/**
 * The effective-row index a picker's selection really names under its filter.
 *
 * `picker.index` indexes `effectiveRows(picker)` — the unfiltered rows plus the custom
 * typed-answer row where the picker allows one — while `pickerShown(picker)` is the subset
 * the filter leaves visible. Reading the index off the unfiltered list let a filter whose
 * first visible row is not row 0 submit a hidden permission or answer, and let a filter
 * that matches nothing submit row 0 anyway (Round-5 U01). Every resolution therefore goes
 * through this: a visible index stands, a hidden one falls back to the first visible row,
 * and a filter that leaves nothing visible names no row at all.
 *
 * @param picker the picker as it stands now (its filter included)
 * @param index the selection the picker carries (an `effectiveRows` index, or `undefined`)
 * @returns the visible `effectiveRows` index to act on, or `undefined` when nothing is shown
 */
function visiblePickerIndex(picker: Picker, index: number | undefined): number | undefined {
  const shown = pickerShown(picker)
  if (shown.length === 0) return undefined
  if (index !== undefined && shown.includes(index)) return index
  return shown[0]
}

/**
 * `picker` under a new filter, its selection moved to the first row the filter leaves
 * visible (Round-5 U01). Row 0 of the unfiltered list is often hidden by the new query,
 * and a filter that matches nothing leaves `index` at 0 with nothing shown — which
 * {@link visiblePickerIndex} then resolves to no row at all, so Enter submits nothing.
 *
 * A picker instance's generation is carried through (the spread keeps it), so a key
 * arriving in the same stdin chunk as the filter edit still resolves against this instance.
 *
 * @param picker the picker whose filter is being edited
 * @param filter the complete new filter text
 * @returns the picker with the new filter and its selection normalised
 */
function pickerWithFilter<T extends Picker>(picker: T, filter: string): T {
  const next = { ...picker, filter }
  return { ...next, index: pickerShown(next)[0] ?? 0 }
}

export function App({
  controller, profileName, fullscreen, startResumePicker = false,
  initialPreferences, initialDetectedTheme, onThemeChange, onLayoutChange,
  themeRegistry, themeAutoPair,
  persistPreferences = updatePreferences, enableHyperlinks,
  notificationOptions,
  runShell = runLocalShell,
  editExternal = editInExternalEditor,
  loadGitDiff = readWorkingTreeDiff,
  writeExport = writeSessionExport,
  readClipboardImage = readClipboardImageAsync,
  runDoctor = defaultRunDoctor,
}: {
  controller: SessionController
  profileName: string
  fullscreen: boolean
  startResumePicker?: boolean
  /** Preferences loaded from disk before the mount (`/config` starts from these). */
  initialPreferences?: TuiPreferences
  /** The terminal background probed before Ink took over stdin; `COLORFGBG` when absent. */
  initialDetectedTheme?: ThemeName
  /**
   * The active theme after a `/theme` or `/config` change, so the exit transcript matches:
   * the resolved polarity and the concrete palette (a custom `config.toml` theme's palette
   * is not one of the built-in ones).
   */
  onThemeChange?: (theme: ThemeName, palette: Palette) => void
  /** The live transcript layout knobs, so the exit transcript matches what the user saw. */
  onLayoutChange?: (layout: { rail: TurnRail; banner: BannerStyle; density: DensityStyle; timestamps: boolean }) => void
  /** The theme registry to resolve against (built-ins, plus any custom `config.toml` themes). */
  themeRegistry?: readonly ThemeMeta[]
  /** The `auto` dark/light pairing from `config.toml [ui]`. */
  themeAutoPair?: AutoThemePair
  /**
   * Where `/theme` and `/config` persist. Defaults to `updatePreferences`, which merges
   * the patch into the file, so toggling a preference never wipes a profile's saved
   * endpoints; injectable so tests never touch the state dir.
   */
  persistPreferences?: (prefs: TuiPreferences) => { ok: boolean; error?: string }
  /**
   * Test/override seam for terminal notifications: `env` resolves `auto`, `isTTY` overrides
   * the Ink stdout TTY check, and `write` receives the formatted escape sequence.
   */
  notificationOptions?: NotifyEmitOptions
  /**
   * Whether painted rows may carry OSC 8 hyperlinks for a validated `span.href`. Defaults to
   * `hyperlinksSupported()`, which checks the terminal; injectable so tests are deterministic.
   */
  enableHyperlinks?: boolean
  /**
   * How a local `!<command>` passthrough is executed. Defaults to the real shell runner;
   * injectable so tests never spawn a process.
   */
  runShell?: typeof runLocalShell
  /**
   * How Ctrl+G hands the draft to `$VISUAL`/`$EDITOR`. Defaults to the real editor
   * round-trip; injectable so tests never spawn an editor.
   */
  editExternal?: typeof editInExternalEditor
  /**
   * How `/diff` reads the working tree. Defaults to the real git reader; injectable so
   * tests never spawn a `git` process.
   */
  loadGitDiff?: typeof readWorkingTreeDiff
  /**
   * How `/export [path]` writes the Markdown file. Defaults to the real writer; injectable
   * so tests never write into the repository's working directory.
   */
  writeExport?: typeof writeSessionExport
  /**
   * How Ctrl+V/Alt+V reads a clipboard image. Defaults to the async native reader;
   * injectable so tests never touch the host clipboard.
   */
  readClipboardImage?: typeof readClipboardImageAsync
  /**
   * How `/doctor` collects the local runtime report. Defaults to the real offline
   * diagnostics; injectable so tests never spawn binaries or touch the machine state.
   */
  runDoctor?: typeof defaultRunDoctor
}): React.ReactElement {
  const state = useSyncExternalStore(controller.subscribe, controller.getSnapshot)
  /**
   * Terminal notification mode: the preference resolved from `preferences.json` / `[ui]`
   * defaults at startup, stored live in `UiStore` and persisted through `persistPrefs`.
   */
  const initialNotifyMode: NotifyMode = initialPreferences?.notify ?? DEFAULT_NOTIFY_MODE
  /** Native commands this profile can serve; undefined means unknown, so nothing is hidden. */
  const nativeCommands = controller.nativeCommandNames()
  /**
   * The active profile (Flare or DST): its own slash commands and shortcut wording
   * extend the core's. Stubbed controllers in tests carry no profile.
   */
  const profile = controller.profile as ProfileExtension | undefined
  /** Static profile commands take part in local dispatch; dynamic ones pass through as prompts. */
  const extraCommands = profile?.commands
  const dynamicCommands = profile?.dynamicCommands?.(state) ?? []
  const menuCommands = mergeProfileCommands(extraCommands, dynamicCommands, nativeCommands)
  /** Dynamic rows that actually survived collision precedence (Tab leaves room for arguments). */
  const dynamicCommandNames = new Set(
    dynamicCommands.filter(command => menuCommands.includes(command)).map(command => command.name),
  )
  const capabilities = state.bridgeMethods
  const shortcuts = profileShortcuts(profile?.shortcutOverrides, profile?.extraShortcuts)
  const [, setTick] = useState(0)
  // The stream is read BEFORE the first paint: the initial dimensions are the terminal's
  // real ones, so nothing is wrapped at a placeholder width and reprinted on resize (S11).
  const { stdout } = useStdout()
  const [dims, setDims] = useState(() => streamDims(stdout))
  /** Keep the latest notification options without restarting the controller subscription. */
  const notificationOptionsRef = useRef(notificationOptions)
  notificationOptionsRef.current = notificationOptions
  /** The per-mount tracker turning controller snapshots into deduplicated drafts. */
  const notifyTrackerRef = useRef<NotificationTracker | undefined>(undefined)
  /**
   * Emit one sanitized notification to Ink's stdout when the mode is enabled and the
   * stream is a TTY. Writing to `stdout` (not `process.stdout`) keeps the TTY gate and the
   * bytes in one place, and `notificationOptions` lets tests capture them deterministically.
   */
  const emitNotification = (payload: TerminalNotification): void => {
    if (isTuiExiting()) return
    const options = notificationOptionsRef.current
    const stream = stdout as unknown as { isTTY?: boolean; write?: (chunk: string) => unknown }
    const isTTY = options?.isTTY ?? stream.isTTY === true
    const mode = ui.get().prefs.notify
    if (!isTTY || mode === 'off') return
    const write = options?.write ?? ((sequence: string): void => {
      if (typeof stream.write === 'function') stream.write(sequence)
      else process.stdout.write(sequence)
    })
    emitTerminalNotification(mode, payload, {
      env: options?.env ?? process.env,
      isTTY,
      write,
    })
  }
  const emitNotificationRef = useRef(emitNotification)
  emitNotificationRef.current = emitNotification
  /** What the terminal said its background is; fixed for the mount, probed before Ink. */
  const detectedTheme = useRef<ThemeName>(initialDetectedTheme ?? detectTheme()).current
  // The palette that applies right now: the highlighted `/theme` row while the picker is
  // previewing, else the committed preference. `themePref` may name any built-in curated
  // palette or a custom `config.toml` theme, so it resolves against the live registry
  // (`auto` follows the terminal, an unknown or deleted id falls back to `auto` so a stale
  // preferences file never breaks startup).
  const registry = themeRegistry ?? DEFAULT_THEME_REGISTRY
  /**
   * The initial theme: `DSH_TUI_THEME` overrides the saved preference for this invocation
   * only. `persistPrefs` writes only explicit overrides, so toggling another `/config` row
   * never copies the env theme into the saved file behind the user's back.
   */
  const initialThemePref: ThemePreference =
    envThemeOverride(process.env, registry) ?? initialPreferences?.theme ?? 'auto'
  /**
   * The synchronous UI store (see `./ui-store.ts`): one snapshot holding every piece of UI
   * state a coalesced stdin chunk can touch before React repaints — the composer, pickers and
   * modals, search, and the live preference values. React paints it through
   * `useSyncExternalStore`; every key, paste, mouse event and async picker callback reads
   * `ui.get()` and mutates through `ui.set`/`ui.patch`, so a coalesced chunk always sees the
   * previous callback's result instead of a stale render closure.
   */
  const uiRef = useRef<UiStore | undefined>(undefined)
  uiRef.current ??= createUiStore({
    input: '',
    cursor: 0,
    popupChoice: { menu: 0, mention: 0 },
    historyIndex: null,
    picker: undefined,
    pickerGen: 0,
    pendingPickerToken: null,
    pendingPickerSeq: 0,
    previewTheme: undefined,
    question: undefined,
    approvalChoice: { id: undefined, index: 0 },
    approvalInspect: { id: undefined, open: false, scroll: 0 },
    rewindChoice: undefined,
    search: { open: false, query: '', index: 0 },
    prefs: {
      theme: initialThemePref,
      thinking: state.thinking,
      mouse: initialPreferences?.mouse ?? true,
      expanded: initialPreferences?.expanded ?? false,
      rail: initialPreferences?.rail ?? 'freehand',
      timelineRail: initialPreferences?.timelineRail ?? 'auto',
      banner: initialPreferences?.banner ?? 'full',
      density: initialPreferences?.density ?? 'comfortable',
      footer: initialPreferences?.footer ?? 'full',
      timestamps: initialPreferences?.timestamps ?? false,
      notify: initialNotifyMode,
    },
  })
  const ui = uiRef.current
  const uiState = useSyncExternalStore(ui.subscribe, ui.get)
  /** Shallow-merge preference values into the synchronous snapshot (no-op when unchanged). */
  const setPrefs = (partial: Partial<UiPrefsState>): void => {
    const current = ui.get().prefs
    const next = { ...current, ...partial }
    if ((Object.keys(next) as Array<keyof UiPrefsState>).every(key => next[key] === current[key])) return
    ui.set(prev => ({ ...prev, prefs: next }))
  }
  /** Keep the store's preference snapshot in step with the controller's thinking mode. */
  useEffect(() => {
    if (ui.get().prefs.thinking === state.thinking) return
    setPrefs({ thinking: state.thinking })
  }, [state.thinking])
  const setExpanded = (next: boolean): void => { setPrefs({ expanded: next }) }
  /** The rendered preference values, derived from the live snapshot. */
  const themePref = uiState.prefs.theme
  const railStyle = uiState.prefs.rail
  const timelineRailMode = uiState.prefs.timelineRail
  const bannerStyle = uiState.prefs.banner
  const density = uiState.prefs.density
  const footerStyle = uiState.prefs.footer
  const timestamps = uiState.prefs.timestamps
  const expanded = uiState.prefs.expanded
  const mousePref = uiState.prefs.mouse
  const turnRail: TurnRail = turnRailById(railStyle)
  /** The composer draft and caret as the last painted frame showed them. */
  const input = uiState.input
  const cursor = uiState.cursor
  /**
   * Write the composer: the snapshot updates synchronously, then React repaints it. Ink can
   * hand one stdin chunk to two callbacks in the same tick — a bracketed paste (`usePaste`)
   * followed by the Enter that ends it (`useInput`) — and React batches the renders from
   * both, so the second callback must read this snapshot instead of its render closure
   * (review B04).
   */
  const setDraft = (value: string, position: number = value.length): void => {
    const clamped = Math.max(0, Math.min(value.length, position))
    // A changed draft is a new popup query: its selection starts on the top row again,
    // synchronously, so a key landing in the same tick as an edit — or a paste and the Enter
    // that ends it — never runs the row highlighted for the text that is gone (re-audit R02).
    const draftChanged = value !== ui.get().input
    ui.set(prev => ({
      ...prev,
      input: value,
      cursor: clamped,
      ...(draftChanged ? { popupChoice: { menu: 0, mention: 0 } } : {}),
    }))
  }
  /**
   * When this screen mounted. A terminal that answered the startup OSC 11 / DA1 probe only
   * very late has a short grace window where reply-shaped input is dropped; after it, only
   * an unmistakable reply (starting with ESC `]11;`) is stripped, so ordinary typing that
   * happens to contain `[?1c` or `11;rgb:` passes through untouched.
   */
  const mountedAt = useRef(Date.now())
  const stripLateReply = (chunk: string): string =>
    stripLateTerminalReplies(chunk, Date.now() - mountedAt.current <= LATE_REPLY_WINDOW_MS)
  const [menuDismissed, setMenuDismissed] = useState(false)
  const [mentionDismissed, setMentionDismissed] = useState(false)
  /**
   * The prompt-history cursor lives in the store's synchronous snapshot (v0.6.5 N02): every
   * cursor write goes through here and the arrow handler reads `ui.get().historyIndex`, so a
   * coalesced `↑` + `↓` + Enter chunk always sees the cursor its previous key set.
   */
  const updateHistoryIndex = (next: number | null): void => {
    ui.patch({ historyIndex: next })
  }
  const draft = useRef('')
  const historyWarned = useRef(false)
  const [history, setHistory] = useState<string[]>(() => loadHistory(profileName))
  /**
   * The picker currently open lives in the store's synchronous snapshot: moves, filter edits
   * and transitions all go through {@link setPicker}, which records the new instance before
   * scheduling the repaint, so a key arriving in the same stdin chunk as the arrow that moved
   * the selection still resolves against the row the arrow reached (Round-4 T02).
   */
  const picker = uiState.picker
  /**
   * The token of an async picker load that has begun but not resolved (v0.6.6 G01).
   *
   * Five picker openers (`/model`, `/effort`, `/preset`, `/permission`, `/resume`) await an
   * RPC before they can call `setPicker`, so while that call is in flight `ui.get().picker`
   * is still empty: a key or paste coalesced into the same stdin chunk (`Alt+P`, `↓`, `Enter`
   * with an unsent `!shell` draft) fell straight through to the composer and ran the shell.
   * The opener takes a token synchronously before its first `await` through
   * {@link beginAsyncPicker}; while one is pending `useInput`/`usePaste` consume every key
   * (Escape cancels the pending open so a hung RPC never traps the user), and a completion
   * that no longer owns the token is ignored so a cancelled or superseded RPC can never pop
   * a picker open later.
   */
  /** Mark an async picker load as pending before its first `await`; returns its token. */
  const beginAsyncPicker = (): number => {
    const token = ui.get().pendingPickerSeq + 1
    ui.set(prev => ({ ...prev, pendingPickerSeq: token, pendingPickerToken: token }))
    // A pending open owns the next transition: drop any press armed on the old view and keep
    // bottom-row hit-testing off until a painted frame knows what replaced it (Round-4 T04).
    invalidatePointerPresses()
    beginPanelTransition(undefined)
    return token
  }
  /** Clear the pending flag when `token` still owns it; false once cancelled or superseded. */
  const clearPendingPicker = (token: number): boolean => {
    if (ui.get().pendingPickerToken !== token) return false
    ui.patch({ pendingPickerToken: null })
    return true
  }
  /** Cancel any pending async picker open (Escape while loading, or a synchronous open). */
  const cancelPendingPicker = (): void => {
    if (ui.get().pendingPickerToken === null) return
    ui.set(prev => ({
      ...prev,
      pendingPickerToken: null,
      pendingPickerSeq: prev.pendingPickerSeq + 1,
      pickerGen: prev.pickerGen + 1,
    }))
  }
  /**
   * The palette the open `/theme` picker highlights, previewed live on the next frame
   * without ever reaching disk: `Enter` commits it through `applyTheme`, while `Esc`,
   * closing or replacing the picker, or a session switch drops it so the committed `themePref`
   * applies again with zero I/O.
   */
  const previewTheme = uiState.previewTheme
  const setPreviewTheme = (next: ThemePreference | undefined): void => {
    if (ui.get().previewTheme === next) return
    ui.patch({ previewTheme: next })
  }
  /**
   * The palette value a highlighted theme-picker row stands for, resolved through the
   * filter exactly the way Enter resolves it: a row the filter hid, or a filter that matches
   * nothing, previews the committed theme instead of a row the user cannot see.
   */
  const previewValueOf = (pickerInstance: Picker): ThemePreference | undefined => {
    const index = visiblePickerIndex(pickerInstance, pickerInstance.index)
    const row = index === undefined ? undefined : effectiveRows(pickerInstance)[index]
    return row?.value as ThemePreference | undefined
  }
  /**
   * Full-text search state for the open `/sessions` / `/resume` picker.
   *
   * `baseRef` keeps the metadata page rows so local filtering stays instant and search
   * results only enrich/add rows; `seqRef` is the stale-response fence: every filter
   * change or picker close bumps it, so an older RPC reply (or retry) can never overwrite
   * a newer query or reopen a closed picker. `resultRef` retains the latest hits for the
   * same query so a failed retry cannot wipe an already-rendered partial page.
   */
  const sessionPickerBaseRef = useRef<{ rows: PickerRow[]; subtitle: string } | undefined>(undefined)
  const sessionSearchSeqRef = useRef(0)
  const sessionSearchDebounceRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const sessionSearchRetryRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const sessionSearchResultRef = useRef<{ query: string; hits: SessionSearchHit[]; indexing: boolean } | undefined>(undefined)
  const clearSessionSearchTimers = (): void => {
    if (sessionSearchDebounceRef.current !== undefined) {
      clearTimeout(sessionSearchDebounceRef.current)
      sessionSearchDebounceRef.current = undefined
    }
    if (sessionSearchRetryRef.current !== undefined) {
      clearTimeout(sessionSearchRetryRef.current)
      sessionSearchRetryRef.current = undefined
    }
  }
  const invalidateSessionSearch = (): number => {
    clearSessionSearchTimers()
    sessionSearchResultRef.current = undefined
    sessionSearchSeqRef.current += 1
    return sessionSearchSeqRef.current
  }
  const resetSessionSearchState = (): void => {
    invalidateSessionSearch()
    sessionPickerBaseRef.current = undefined
  }
  /**
   * `/plugins` state: the last `plugins/list` payload and the picker's local collapse,
   * restart-pending and hint state. Kept in refs for synchronous key handling and
   * mirrored in React state so hint/banner updates repaint.
   */
  const pluginsListRef = useRef<PluginsListResult | undefined>(undefined)
  const [pluginsUiState, setPluginsUiState] = useState<PluginsUiState>({
    showCore: false, restartPending: false, sort: 'status',
  })
  const pluginsUiRef = useRef(pluginsUiState)
  pluginsUiRef.current = pluginsUiState
  /** Serializes `/plugins` toggle mutations so a quick double Enter never overlaps RPCs. */
  const pluginToggleInFlightRef = useRef(false)
  const updatePluginsUi = (patch: Partial<PluginsUiState>): PluginsUiState => {
    const next = { ...pluginsUiRef.current, ...patch }
    pluginsUiRef.current = next
    setPluginsUiState(next)
    return next
  }
  /**
   * Open, replace, move, edit or close the active picker.
   *
   * A plain `Picker` value (no `gen`) is a new instance: the generation advances and the
   * selection starts at its own `index`. A value that carries the `gen` of the instance
   * being moved (a row move, a filter edit, a question row toggle) keeps that generation,
   * so keys in the same chunk still resolve against it. `undefined` closes the picker and
   * retires its generation.
   */
  const setPicker = (
    next: Picker | PickerInstance | undefined | ((current: PickerInstance | undefined) => PickerInstance | undefined),
  ): void => {
    // A synchronous picker open supersedes any async picker still loading (v0.6.6 G01): its
    // completion no longer owns the token and is ignored.
    cancelPendingPicker()
    const previous = ui.get().picker
    let resolved = typeof next === 'function' ? next(previous) : next
    if (previous?.action === 'session' && (resolved === undefined || resolved.action !== 'session')) {
      // Closing or replacing the session picker retires every in-flight search reply and
      // its debounce/retry timers before the view goes away.
      resetSessionSearchState()
    } else if (previous?.action === 'session' && resolved !== undefined && resolved.action === 'session' && resolved.filter !== previous.filter) {
      // A filter edit restores the metadata page rows synchronously (local title/preview/id
      // filtering is instant) and debounces a fresh host search for the new query.
      const base = sessionPickerBaseRef.current
      if (base !== undefined) {
        const withBase = { ...resolved, rows: base.rows, subtitle: base.subtitle }
        resolved = { ...withBase, index: pickerShown(withBase)[0] ?? 0 }
      }
      scheduleSessionSearch(resolved.filter)
    }
    if (resolved === undefined) {
      // Closing a picker ends any press armed on its rows: the release lands on a view that
      // no longer holds that row (Round-4 T03). Which view takes the bottom rows back is
      // only known once the next frame paints (the `/` menu may reopen, or the footer), so
      // bottom-row hit-testing stays off until then (Round-4 T04). A closing `/theme` picker
      // drops its live preview: the committed palette repaints.
      pickerPress.current = undefined
      ui.setPanel(undefined)
      ui.set(prev => ({
        ...prev,
        pickerGen: prev.pickerGen + 1,
        picker: undefined,
        previewTheme: undefined,
      }))
      return
    }
    const given = (resolved as { gen?: number }).gen
    const gen = typeof given === 'number' ? given : ui.get().pickerGen + 1
    // Opening a picker, replacing it, or advancing to another step (the rewind target list →
    // its restore-files confirmation) starts a new generation, and a pending mouse press
    // armed on the previous step ends synchronously: releasing over rows that only look like
    // the ones pressed confirms nothing (Round-4 T03). A move inside the same instance — a
    // click or arrow carries its own generation through — keeps the press alive for its
    // release.
    if (previous === undefined || previous.gen !== gen) {
      pickerPress.current = undefined
      // The picker owns the bottom rows from this instant, before the frame paints: a mouse
      // event in the same tick must not hit the menu the picker is replacing (Round-4 T04).
      ui.setPanel('picker')
    } else if (previous.filter !== resolved.filter || previous.rows !== resolved.rows) {
      // Editing the filter changes which row sits on which line: a press armed on the list
      // before the edit would name another row at its release cell, so it ends here in the
      // same tick as the edit (Round-5 U02). An async search merge replaces the rows the
      // same way, so a held press cannot confirm a row that moved under it.
      pickerPress.current = undefined
    }
    const instance: PickerInstance = { ...resolved, gen }
    // Only an open `/theme` picker previews a palette: every highlight move (arrow, wheel,
    // filter edit, click, hover) comes through here, so the preview tracks the row the
    // picker bands in the same tick. Any other view — or a replacement of the theme picker —
    // drops the preview so its palette never outlives the picker that showed it.
    const preview = instance.action === 'theme' ? previewValueOf(instance) : undefined
    ui.set(prev => ({
      ...prev,
      picker: instance,
      pickerGen: Math.max(prev.pickerGen, gen),
      previewTheme: preview,
    }))
  }
  /**
   * Re-render the open session picker from its metadata rows plus the latest ranked hits
   * for `query`, preserving the selected session id across the row reorder when possible.
   */
  const applySessionSearchHits = (query: string, result: SessionSearchResult): void => {
    const base = sessionPickerBaseRef.current
    const current = ui.get().picker
    if (base === undefined || current === undefined || current.action !== 'session') return
    if (sessionSearchQueryFromFilter(current.filter) !== query) return
    let hits = result.hits
    const previous = sessionSearchResultRef.current
    if (hits.length === 0 && previous !== undefined && previous.query === query && previous.hits.length > 0) {
      hits = previous.hits
    }
    const indexing = result.indexing === true
    sessionSearchResultRef.current = { query, hits, indexing }
    const rows = mergeSessionSearchRows(base.rows, hits, {
      query: current.filter.trim(),
      currentSessionId: state.sessionId,
      limit: SESSION_SEARCH_DEFAULT_LIMIT,
      ...(current.sessionAction === 'delete' ? { excludeSessionIds: [state.sessionId] } : {}),
    })
    const subtitle = indexing ? `${base.subtitle} · indexing…` : base.subtitle
    const selected = pickerShown(current).includes(current.index) ? current.rows[current.index] : undefined
    const nextPicker: Picker = { ...current, rows, subtitle }
    let index = selected === undefined ? -1 : rows.findIndex(row => row.value === selected.value)
    if (index < 0) index = pickerShown(nextPicker)[0] ?? 0
    setPicker({ ...nextPicker, index })
  }
  /** Run one debounced session search; stale replies are dropped by `seq`. */
  const runSessionSearch = async (query: string, seq: number, attempt: number): Promise<void> => {
    if (seq !== sessionSearchSeqRef.current) return
    const picked = ui.get().picker
    if (picked === undefined || picked.action !== 'session' || sessionSearchQueryFromFilter(picked.filter) !== query) return
    const liveState = controller.getSnapshot()
    if (!liveState.bridgeMethods.includes(BRIDGE_METHODS.sessionSearch)) return
    const search = (controller as Partial<SessionController>).searchSessions
    if (typeof search !== 'function') return
    let result: SessionSearchResult
    try {
      result = await search.call(controller, query, { cwd: liveState.cwd, limit: SESSION_SEARCH_DEFAULT_LIMIT })
    } catch {
      result = { hits: [], indexing: false }
    }
    if (seq !== sessionSearchSeqRef.current) return
    const live = ui.get().picker
    if (live === undefined || live.action !== 'session' || sessionSearchQueryFromFilter(live.filter) !== query) return
    applySessionSearchHits(query, result ?? { hits: [], indexing: false })
    if (result?.indexing === true && attempt === 0) {
      if (sessionSearchRetryRef.current !== undefined) clearTimeout(sessionSearchRetryRef.current)
      sessionSearchRetryRef.current = setTimeout(() => {
        sessionSearchRetryRef.current = undefined
        void runSessionSearch(query, seq, attempt + 1)
      }, SESSION_SEARCH_RETRY_MS)
    }
  }
  /** Debounce a search for `filter` (>= 2 non-whitespace chars) and fence older replies. */
  const scheduleSessionSearch = (filter: string): void => {
    const seq = invalidateSessionSearch()
    const query = sessionSearchQueryFromFilter(filter)
    if (query === undefined) return
    if (!state.bridgeMethods.includes(BRIDGE_METHODS.sessionSearch)) return
    sessionSearchDebounceRef.current = setTimeout(() => {
      sessionSearchDebounceRef.current = undefined
      void runSessionSearch(query, seq, 0)
    }, SESSION_SEARCH_DEBOUNCE_MS)
  }
  useEffect(() => () => { resetSessionSearchState() }, [])
  /**
   * The open user-question flow (its pending request, the question being answered, the
   * answers already given and the options ticked so far), readable synchronously.
   *
   * A coalesced key chunk (`Enter`, `↓`, `Enter`, `↓`, `Enter` in one stdin write) has every
   * toggle read the snapshot the previous key wrote instead of a stale render closure's
   * checked list (Round-5 U17).
   */
  const setLiveQuestion = (next: QuestionFlow | undefined): void => {
    if (ui.get().question === next) return
    ui.patch({ question: next })
  }
  /**
   * Write the approval modal's inspect view (`v`, Esc, scroll keys) synchronously through the
   * store and repaint: a coalesced chunk (`v`, `End`, `Enter`) resolves its Enter against the
   * inspect state the previous key wrote (v0.6.4 H01).
   */
  /** Write the whole inspect record (approval id, open flag, scroll) in one snapshot. */
  const setApprovalInspectState = (next: ApprovalInspect): void => {
    ui.set(prev => ({ ...prev, approvalInspect: next }))
  }
  /**
   * The `v` inspect view this frame paints, derived purely from the snapshot and gated on the
   * approval request the controller is asking about right now: an approval that was replaced
   * or dismissed paints the normal modal until the new request opens its own inspect view.
   */
  const renderedApprovalId = state.pendingApproval?.id
  const approvalInspect = uiState.approvalInspect.id === renderedApprovalId && uiState.approvalInspect.open
  const approvalInspectScroll = approvalInspect ? uiState.approvalInspect.scroll : 0
  /**
   * The wrapped preview-row count of the last painted approval modal: the `v` view only
   * opens when there are rows to inspect, and both dispatch paths read the same count.
   */
  const approvalPreviewRowsRef = useRef(0)
  const [helpOpen, setHelpOpenState] = useState(false)
  const helpOpenRef = useRef(false)
  /** Keep the synchronous help-open mirror in step with the rendered state. */
  const setHelpOpen = (next: boolean): void => {
    helpOpenRef.current = next
    setHelpOpenState(next)
  }
  const [helpPage, setHelpPage] = useState(0)
  const [flash, setFlash] = useState<{ text: string; until: number } | undefined>(undefined)
  /**
   * The turn the double-Esc picker's second step is confirming, readable synchronously: the
   * confirmation step is a picker instance of its own, and the turn it confirms is set in
   * the same synchronous transition that opens it (Round-4 T02).
   */
  const setRewindChoice = (next: RewindChoice | undefined): void => {
    if (ui.get().rewindChoice === next) return
    ui.patch({ rewindChoice: next })
  }
  /** Ctrl+F: transcript search mode, its query and the active match, derived from the store. */
  const searchOpen = uiState.search.open
  const searchQuery = uiState.search.query
  const searchIndex = uiState.search.index
  /** `/diff`: the working-tree diff overlay, its tab, layout mode and scroll offset. */
  const [diffOverlay, setDiffOverlayState] = useState<DiffOverlayState | undefined>(undefined)
  const diffOverlayRef = useRef<DiffOverlayState | undefined>(undefined)
  const activePickerRef = useRef(false)
  /**
   * Keep the synchronous overlay mirror in step with every transition (including async
   * `/diff` refreshes) so reverse-RPC handlers fail closed against the live view.
   */
  const setDiffOverlay = (
    next: DiffOverlayState | undefined | ((current: DiffOverlayState | undefined) => DiffOverlayState | undefined),
  ): void => {
    const resolved = typeof next === 'function' ? next(diffOverlayRef.current) : next
    diffOverlayRef.current = resolved
    setDiffOverlayState(resolved)
  }
  /** Generic profile-owned read-only overlay (tabs + scroll) and its synchronous mirror. */
  const [profileOverlay, setProfileOverlayState] = useState<ProfileOverlayState | undefined>(undefined)
  const profileOverlayRef = useRef<ProfileOverlayState | undefined>(undefined)
  const profileOverlayReloadSeq = useRef(0)
  const profileOverlayReloading = useRef<number | null>(null)
  const profileOverlayGeneration = useRef(0)
  const [profileOverlayAutoTick, setProfileOverlayAutoTick] = useState(0)
  const setProfileOverlay = (
    next: ProfileOverlayState | undefined | ((current: ProfileOverlayState | undefined) => ProfileOverlayState | undefined),
  ): void => {
    const resolved = typeof next === 'function' ? next(profileOverlayRef.current) : next
    profileOverlayRef.current = resolved
    setProfileOverlayState(resolved)
  }
  helpOpenRef.current = helpOpen
  diffOverlayRef.current = diffOverlay
  profileOverlayRef.current = profileOverlay
  const [anchor, setAnchor] = useState<number | null>(null)
  const [toolOpen, setToolOpen] = useState<Map<string, boolean>>(() => new Map())
  const [reasoningOpen, setReasoningOpen] = useState<Map<number, boolean>>(() => new Map())
  const [turnOpen, setTurnOpen] = useState<Map<number, boolean>>(() => new Map())
  const [selection, setSelection] = useState<TextSelection | undefined>(undefined)
  const mouseCapture = fullscreen ? mousePref : false
  /** Whether this mount actually turned terminal mouse tracking on (`/mouse`, startup, `/config`). */
  const mouseTracking = useRef(fullscreen && mousePref)
  const press = useRef<{ x: number; y: number } | undefined>(undefined)
  const selectionGesture = useRef<SelectionGesture | undefined>(undefined)
  const lastTextClick = useRef<TextClickState | undefined>(undefined)
  /**
   * A mouse press armed on a picker row: where it landed, which row it named, the value that
   * row stood for, and what the frame showed at that moment — the approval request's id, or
   * the picker instance's `gen` (Round-4 T03).
   *
   * A release answers only the very target the press was armed against: a press on A's Allow
   * released after A was rejected and B took the modal over confirms nothing (Round-4 T01),
   * and a press on one picker step released after the picker moved to another step — the
   * rewind target list opening its restore-files confirmation — confirms nothing either:
   * every picker transition clears the pending press synchronously ({@link setPicker}) and
   * the release re-reads the row's value off the live instance before committing
   * (Round-4 T02, T03).
   *
   * The press also records the layout and list view it was armed on — the terminal's
   * dimensions, the picker's top row and the filter text. Filtering renumbers which row sits
   * on which line and a resize moves every painted row, so a press armed before either
   * otherwise found another row (or nothing) at the same cell, matched its value and
   * dispatched it (Round-5 U02). Both a filter edit and a resize end the press in the same
   * tick ({@link setPicker}, the resize effect), and the release re-reads the visible line
   * mapping at its own coordinates and requires the same row index, row value, picker
   * generation and layout before committing.
   */
  const pickerPress = useRef<{
    x: number
    y: number
    row: number
    value: string
    /** The terminal size the press was armed on: a resize between press and release ends it. */
    cols: number
    rows: number
    /** The picker's top row when pressed: the same screen row maps to another line after a resize. */
    top: number
    /** The list filter the press was armed on: filtering renumbers the visible rows. */
    filter: string
    approvalId?: string
    gen?: number
  } | undefined>(undefined)
  const popupPress = useRef<PopupPress | undefined>(undefined)
  /**
   * Drop every pending mouse press, synchronously.
   *
   * A press armed on a picker row or a popup row belongs to the view that was on screen when
   * it landed. Any transition to another view — a picker step, the search bar, the help
   * grid, a diff overlay, the approval inspect view — ends it in the same tick, so the
   * release can never commit against rows that replaced the ones pressed (Round-4 T03).
   */
  const invalidatePointerPresses = (): void => {
    pickerPress.current = undefined
    popupPress.current = undefined
  }
  /**
   * Begin a view transition that takes the bottom rows over — or hands them back.
   *
   * The panel a frame paints (`bottomPanel`) is only recomputed when React renders, so the
   * key handler opening the search bar and a mouse event arriving in the same tick both
   * still see the frame that was on screen before. Reading that stale paint armed the hidden
   * `/` menu under the search bar, and a release in the same tick ran `rewindSession(1)`
   * (Round-4 T04). The transition records the panel it is heading to — `undefined` when
   * only the next frame knows how the bottom rows end up — and drops every pending press in
   * this same tick; bottom-row hit-testing is off until a painted frame agrees with the
   * mirror again.
   */
  const beginPanelTransition = (panel: BottomPanel | undefined): void => {
    ui.setPanel(panel)
    invalidatePointerPresses()
  }
  /** Close the generic profile overlay with every fence and lifecycle callback updated. */
  const closeProfileOverlay = (): void => {
    const closing = profileOverlayRef.current
    profileOverlayReloadSeq.current += 1
    profileOverlayGeneration.current += 1
    profileOverlayReloading.current = null
    beginPanelTransition(undefined)
    setProfileOverlay(undefined)
    try { closing?.spec.onClose?.() } catch { /* profile cleanup is best effort */ }
  }
  const busySince = useRef<number | undefined>(undefined)
  /** When the last idle Esc landed: a second one inside DOUBLE_ESC_MS rewinds. */
  const lastEsc = useRef<number | undefined>(undefined)
  /** Local `!<command>` runs in flight, keyed by shell item id, so Esc can abort the group. */
  const runningShells = useRef(new Map<number, AbortController>())
  /** True while the external editor (Ctrl+G) owns the terminal: Ctrl+G is ignored meanwhile. */
  const editorOpen = useRef(false)
  /**
   * The SGR mouse `stdin` 'data' listener, published by the effect near `mouseRef` so the
   * external editor (Ctrl+G) can detach it: a 'data' listener switches stdin into flowing
   * mode and keeps libuv reading fd 0 in parallel with the editor child, stealing about half
   * its keystrokes while Ink is suspended.
   */
  const mouseInputRef = useRef<{ detach: () => void; attach: () => void } | undefined>(undefined)
  /**
   * Folded pastes: pill id -> the verbatim text the pill stands for. The draft only ever
   * carries `[Pasted #N · M lines]`, so the store is what submit and Ctrl+G expand from.
   */
  const pasteStore = useRef(new Map<number, string>())
  const nextPasteId = useRef(1)
  /**
   * Attached images keyed by their `[Image #N]` pill id. Only images whose exact token is
   * in the live draft stay here; undo/stash snapshots carry their own map copies so an
   * undone deletion or a restored stash brings its image back with its token.
   */
  const imageStore = useRef(new Map<number, InlineImage>())
  const nextImageId = useRef(1)
  /**
   * The draft's attached images while the user browses prompt history (`↑`/`↓`), paired
   * with `draftPills` so plain history text never sees a live `[Image #N]` token.
   */
  const draftImages = useRef<Map<number, InlineImage> | undefined>(undefined)
  /** One clipboard image read at a time: Ctrl+V/Alt+V while a read is in flight is ignored. */
  const clipboardReadInFlight = useRef(false)
  /**
   * The draft's folded pastes while the user browses prompt history (`↑`/`↓`). History
   * entries are plain text — they can mention a literal `[Pasted #1 · 7 lines]` that merely
   * looks like a live pill — so the store is stashed and emptied for the duration of the
   * browsing, and handed back when `↓` returns to the draft.
   */
  const draftPills = useRef<Map<number, string> | undefined>(undefined)
  /** Bounded draft undo stack (`Ctrl+Z`); cleared on submission and session switch. */
  const undoStack = useRef(new DraftUndoStack())
  /** One stashed draft (`Alt+S`); cleared on session switch. */
  const stashedDraft = useRef<DraftSnapshot | undefined>(undefined)
  /** The current composer state as an undo/stash snapshot, attached images included. */
  const draftSnapshot = (): DraftSnapshot => {
    const images = imageStore.current.size > 0 ? new Map(imageStore.current) : undefined
    return {
      value: ui.get().input,
      cursor: ui.get().cursor,
      ...(images === undefined ? {} : { images }),
    }
  }
  /** Restore one undo/stash snapshot: text, cursor and the attached image map together. */
  const applyDraftSnapshot = (snapshot: DraftSnapshot): void => {
    imageStore.current = snapshot.images === undefined ? new Map() : new Map(snapshot.images)
    setDraft(snapshot.value, snapshot.cursor)
  }
  /** Draft texts whose folded-paste payloads pruning must retain. */
  const retainedDraftValues = (): string[] => {
    const values = undoStack.current.referencedValues()
    if (stashedDraft.current !== undefined) values.push(stashedDraft.current.value)
    return values
  }
  /** Drop stored pastes no live draft, undo snapshot or stashed draft still references. */
  const prunePasteStore = (value: string = ui.get().input): void => {
    pruneUnusedPills(value, pasteStore.current, retainedDraftValues())
  }
  /** Drop attached images whose exact `[Image #N]` token no longer sits in the live draft. */
  const pruneImageStore = (value: string = ui.get().input): void => {
    pruneUnusedImages(value, imageStore.current)
  }
  /** Drop every folded paste not needed by the undo stack or stashed draft. */
  const clearPasteStore = (): void => {
    draftPills.current = undefined
    pruneUnusedPills('', pasteStore.current, retainedDraftValues())
  }
  const clearImageStore = (): void => {
    draftImages.current = undefined
    imageStore.current = new Map()
  }
  /**
   * Move the pill allocator past every `#N` any pill-shaped token in `text` names.
   *
   * `highestPasteIdIn` only reports ids the allocator can actually issue (safe, positive, at
   * most `MAX_PASTE_ID`), so a history entry carrying `[Pasted #9007199254740993 · 7 lines]`
   * leaves the counter alone instead of parking it where `+ 1` is a no-op; and the counter
   * itself never leaves the valid range, so `nextPasteIdAfter` keeps it incrementing.
   */
  const bumpPasteIdPast = (text: string): void => {
    if (!isPasteId(nextPasteId.current)) nextPasteId.current = 1
    const highest = highestPasteIdIn(text)
    if (highest >= nextPasteId.current) nextPasteId.current = nextPasteIdAfter(highest)
  }
  /** Move the image-pill allocator past every `[Image #N]` token in `text`. */
  const bumpImageIdPast = (text: string): void => {
    if (!isPasteId(nextImageId.current)) nextImageId.current = 1
    const highest = highestImageIdIn(text)
    if (highest >= nextImageId.current) nextImageId.current = nextPasteIdAfter(highest)
  }
  // One transcript memo for this mount: the 50 ms activity tick reuses the whole
  // render, and a new item only re-renders from the last completed turn on.
  const renderCache = useRef<LogRenderCache | undefined>(undefined)
  renderCache.current ??= createLogRenderCache()
  /**
   * The append-only rows Ink's `<Static>` has been given this session (S11): rows already
   * printed stay byte-for-byte as printed and only newly settled items' rows are appended.
   */
  const staticFeed = useRef<StaticFeed>({
    sessionId: '', width: 0, layoutKey: '', thinking: 'titles', expanded: false,
    reasoningFolds: new Map(), toolFolds: new Map(), turnFolds: new Map(),
    items: 0, prefixRows: 0, refs: [], rows: [], generation: 0,
  })
  /**
   * A private render cache for the one question a resize asks: how many rows the items
   * already printed occupy at the new width. Keeping it apart from `renderCache` means the
   * measurement never replaces the live transcript's cached render.
   */
  const staticPrefixCache = useRef<LogRenderCache | undefined>(undefined)
  staticPrefixCache.current ??= createLogRenderCache()
  /**
   * One-entry memo for the Ctrl+F search: the matches of the last (transcript, query) pair.
   *
   * Typing in the search bar runs `findMatches` synchronously (`updateSearch`) to jump to
   * the newest match, and the render that `setSearchQuery` schedules then asks the same
   * question again. Keying this synchronous cache on the transcript array identity and the
   * query lets that render reuse the pass `updateSearch` just ran, so a keystroke scans the
   * transcript once instead of twice (v0.5.6 Phase 2).
   */
  const searchMemo = useRef<{ lines: readonly RenderedLine[]; query: string; matches: SearchMatch[] } | undefined>(undefined)
  const { exit, suspendTerminal } = useApp()
  /**
   * Ink's stdin context. `internal_eventEmitter` is the emitter Ink dispatches every parsed
   * key event on (`'input'`), in stream order — the single point where a queued mouse event
   * can be interleaved with the keys that arrived in the same stdin chunk (Round-5 U04).
   */
  const stdinContext = useStdin() as unknown as {
    stdin: NodeJS.ReadableStream
    internal_eventEmitter?: {
      prependListener?: (event: string, listener: (input: unknown) => void) => unknown
      on: (event: string, listener: (input: unknown) => void) => unknown
      removeListener: (event: string, listener: (input: unknown) => void) => unknown
    }
  }
  const { stdin, internal_eventEmitter } = stdinContext
  // The live preview only paints while a `/theme` picker actually owns the screen: a modal
  // preempting the picker (an approval request) renders the committed palette, never an
  // uncommitted highlight left behind by the hidden picker.
  const previewActive = state.pendingApproval === undefined && picker?.action === 'theme'
  const effectiveThemePref = effectiveThemePreference(previewActive, previewTheme, themePref)
  const themeEntry = resolveThemeEntry(effectiveThemePref, detectedTheme, registry, themeAutoPair ?? DEFAULT_AUTO_PAIR)
  const palette = themeEntry.palette
  // OSC 8 is opt-out (DSH_TUI_HYPERLINKS=0) and off on terminals that would not open a link:
  // when it is off, a span's `href` is simply never painted.
  const linksEnabled = enableHyperlinks ?? hyperlinksSupported()
  // The exit-time transcript (plainTranscript in tui.tsx) follows the COMMITTED theme — an
  // uncommitted `/theme` preview never reaches it — and an adaptive palette (`ansi`) reports
  // the polarity the startup probe detected rather than a hardcoded one.
  const committedEntry = previewActive
    ? resolveThemeEntry(themePref, detectedTheme, registry, themeAutoPair ?? DEFAULT_AUTO_PAIR)
    : themeEntry
  const committedTheme: ThemeName = committedEntry.polarity === 'adaptive' ? detectedTheme : committedEntry.polarity
  const onThemeChangeRef = useRef(onThemeChange)
  onThemeChangeRef.current = onThemeChange
  useEffect(() => { onThemeChangeRef.current?.(committedTheme, committedEntry.palette) }, [committedTheme, committedEntry.palette])
  // The exit transcript follows the live layout knobs too (`plainTranscript` in tui.tsx).
  const onLayoutChangeRef = useRef(onLayoutChange)
  onLayoutChangeRef.current = onLayoutChange
  useEffect(() => {
    onLayoutChangeRef.current?.({ rail: turnRail, banner: bannerStyle, density, timestamps })
  }, [turnRail, bannerStyle, density, timestamps])
  // An open approval modal re-renders on every timer tick and keypress with the SAME request:
  // the profile's customization is memoised by request identity (id, tool, reason, profile,
  // bridge methods) so a 1 MB Flare reason is not re-split into preview rows every frame.
  // `chrome.ts` memoises the cap + escape + wrap by `(approvalId, previewText, width, title,
  // subtitle)` on top of that.
  const approvalViewMemo = useRef<{ key: string; view: ApprovalCustomization | undefined } | undefined>(undefined)

  useEffect(() => {
    const stream = stdout as unknown as {
      columns?: number; rows?: number
      on?: (event: string, listener: () => void) => void
      off?: (event: string, listener: () => void) => void
    }
    const update = (): void => {
      const next = streamDims(stream)
      // A resize moves every painted row — the picker's top row included — so a press armed
      // on one row lands on another (or on nothing) after it: the pending press ends here, in
      // the same tick as the layout change, instead of committing whatever the release cell
      // now names (Round-5 U02).
      invalidatePointerPresses()
      // The same size keeps the same state object: the effect's first run (already applied by
      // the lazy initial state) then costs only the tick.
      setDims(previous => (previous.cols === next.cols && previous.rows === next.rows ? previous : next))
      setTick(value => value + 1)
    }
    update()
    stream.on?.('resize', update)
    return () => { stream.off?.('resize', update) }
  }, [stdout])

  // Terminal notifications observe every controller snapshot synchronously (so a cancel
  // that sets `stopping` and an idle status in the same tick are both seen). The baseline
  // observation on mount records any already-pending approval/question as seen, so initial
  // connect, resume replay and retries never fire on state that was already on screen.
  useEffect(() => {
    const tracker = new NotificationTracker()
    notifyTrackerRef.current = tracker
    const observe = (): void => {
      for (const draft of tracker.observe(controller.getSnapshot())) emitNotificationRef.current(draft)
    }
    observe()
    const unsubscribe = controller.subscribe(observe)
    return () => {
      unsubscribe()
      if (notifyTrackerRef.current === tracker) notifyTrackerRef.current = undefined
    }
  }, [controller])

  const busy = state.inFlight || state.status === 'running'
  /** A local `!<command>` is still running: its card streams output and repaints on the tick. */
  const shellRunning = state.items.some(item => item.kind === 'shell' && item.status === 'running')
  // A profile may be animating while the main turn is idle (Flare's `/btw` cards).
  // `state.connecting` keeps the 50 ms tick alive too: the `Connecting to <profile>…` footer
  // carries a braille spinner that must turn while the connection is still booting
  // (v0.6.2 startup audit L1).
  const animating = busy || profile?.isActivityAnimating?.(state) === true || shellRunning || state.connecting === true
  useEffect(() => {
    if (!busy) { busySince.current = undefined; if (!animating) return }
    busySince.current ??= Date.now()
    const timer = setInterval(() => { setTick(value => value + 1) }, 50)
    return () => { clearInterval(timer) }
  }, [busy, animating])

  useEffect(() => {
    setAnchor(null); setToolOpen(new Map()); setReasoningOpen(new Map()); setTurnOpen(new Map())
    setSelection(undefined); selectionGesture.current = undefined; lastTextClick.current = undefined
    press.current = undefined; pickerPress.current = undefined; popupPress.current = undefined
    // A session switch closes every view (search, help, pickers, the diff overlay) at once:
    // bottom-row hit-testing stays off until the new session's first frame paints
    // (Round-4 T04).
    ui.setPanel(undefined)
    // A `/theme` preview belongs to the session it was opened in: the picker closes and
    // the preview drops, so the new session paints the committed palette with no write.
    setPreviewTheme(undefined)
    if (ui.get().picker?.action === 'theme') setPicker(undefined)
    setRewindChoice(undefined); lastEsc.current = undefined
    ui.set(prev => ({ ...prev, search: { ...prev.search, open: false, query: '', index: 0 } }))
    // A `/diff` overlay belongs to the session it was opened in (its `cwd` may differ).
    setDiffOverlay(undefined)
    // A profile overlay is bound to the session it was opened for too.
    const closingOverlay = profileOverlayRef.current
    profileOverlayReloadSeq.current += 1
    profileOverlayGeneration.current += 1
    profileOverlayReloading.current = null
    setProfileOverlay(undefined)
    try { closingOverlay?.spec.onClose?.() } catch { /* profile cleanup is best effort */ }
    // A background `!<command>` from the session being left must not outlive it — and must
    // not steal Esc/Ctrl+C from the new session: abort every shell still in flight, and say
    // so — the card it was streaming into is no longer part of the session on screen.
    if (abortRunningShells()) showFlash('Shell command cancelled (session switched)', 3)
    // A history browse from the session being left is abandoned: the composer is
    // showing a plain history entry whose pills were never live, and the draft typed before
    // ↑ — with its stashed pastes — is still in `draft.current`/`draftPills.current`. Leaving
    // that stash around let a later `↓` put the old draft back with an emptied paste store,
    // resurrecting a literal `[Pasted #N · M lines]` token whose paste was gone. Put the
    // draft and its pastes back now, so the composer, the store and the cursor agree again.
    // The live cursor tells whether a history browse is in progress, synchronously: a switch
    // landing in the same chunk as `↑` still puts the stashed draft and its pastes back.
    let composer = ui.get().input
    let composerRestored = false
    if (ui.get().historyIndex !== null) {
      const restoredPills = draftPills.current ?? new Map<number, string>()
      pasteStore.current = restoredPills
      imageStore.current = draftImages.current ?? new Map()
      composer = draft.current
      composerRestored = true
      updateHistoryIndex(null)
    }
    draft.current = ''
    draftPills.current = undefined
    draftImages.current = undefined
    // Undo history and a stashed draft belong to the session being left.
    undoStack.current.clear()
    stashedDraft.current = undefined
    // Pending composer images belong to the session being left: strip their exact pill
    // tokens from any surviving draft text so no `[Image #N]` token is left dangling.
    const beforeStrip = composer
    composer = stripImagePills(beforeStrip, imageStore.current)
    imageStore.current = new Map()
    nextImageId.current = 1
    bumpImageIdPast(composer)
    if (composerRestored || composer !== beforeStrip) {
      setDraft(composer, composerRestored ? composer.length : Math.min(ui.get().cursor, composer.length))
    }
    // A folded paste still sitting in the composer keeps its stored text across the switch:
    // prune only the entries no live pill token refers to instead of clearing the whole store.
    prunePasteStore(composer)
  }, [state.sessionId])
  useEffect(() => {
    // A replaced or dismissed approval ends the previous request's state: a press armed on its
    // rows belongs to that request (the rows of the replacement are a different target even
    // where they line up, Round-4 T03), and both the selected row and the `v` inspect view
    // reset to the new request. Every synchronous key and pointer handler gates on the live
    // approval id (`liveApprovalId`), so a key arriving before this effect still sees row 0
    // and a closed inspect view without any snapshot write during render.
    const id = state.pendingApproval?.id
    pickerPress.current = undefined
    ui.set(prev => prev.approvalChoice.id === id && prev.approvalInspect.id === id
      ? prev
      : {
          ...prev,
          approvalChoice: { id, index: 0 },
          approvalInspect: { id, open: false, scroll: 0 },
        })
  }, [state.pendingApproval])
  useEffect(() => {
    // A failed startup `--resume <id>` or `-c` hands the prompt typed while connecting back
    // to the composer (v0.6.4 H03): nothing reached a session the user never chose. Adopt it
    // once the composer is free so it can be edited and submitted explicitly.
    if (state.restoredDraft === undefined) return
    if (ui.get().input.length > 0) return
    const take = controller.takeRestoredDraft
    if (typeof take !== 'function') return
    const restored = take.call(controller)
    if (restored === undefined || restored.length === 0) return
    clearHint()
    setDraft(restored)
  }, [state.restoredDraft, input])
  useEffect(() => {
    if (flash === undefined) return
    const timer = setTimeout(() => {
      setFlash(current => current === flash && current.until <= Date.now() ? undefined : current)
    }, Math.max(0, flash.until - Date.now()))
    return () => { clearTimeout(timer) }
  }, [flash])

  useEffect(() => {
    const pending = state.pendingQuestion
    if (pending === undefined) {
      setLiveQuestion(undefined)
      setPicker(current => current?.action === 'question' ? undefined : current)
      return
    }
    const first = pending.questions[0]
    if (first === undefined) { controller.cancelQuestion(); return }
    setLiveQuestion({ pending, index: 0, answers: [], checked: [] })
    setPicker(questionPicker(first, 0, pending.questions.length, []))
  }, [state.pendingQuestion])

  const width = dims.cols
  const rows = dims.rows
  // `/diff` overlay geometry: the header and footer own one row each, so fullscreen gives
  // the diff exactly `rows - 2` rows (padded when short, keeping the screen full); inline
  // shows a bounded slice in the live region. The scroll offset is clamped at render, so a
  // refresh that shrinks the diff can never leave the view past its end.
  const overlayViewport = fullscreen ? Math.max(1, rows - 2) : Math.max(8, rows - 6)
  // Memoised: a diff of up to 512 KiB per stream renders to tens of thousands of rows, and
  // the 50 ms busy/animating tick re-renders this component while a turn or a `!` shell is
  // running. Rebuilding the overlay on every tick would burn a frame for a view whose
  // data, tab and width did not change.
  const overlayLines = useMemo(
    () => (diffOverlay === undefined ? [] : buildDiffOverlayLines(diffOverlay.data, diffOverlay.tab, width, diffOverlay.layout)),
    [diffOverlay?.data, diffOverlay?.tab, diffOverlay?.layout, width],
  )
  const overlayMaxScroll = Math.max(0, overlayLines.length - overlayViewport)
  const overlayScroll = Math.min(diffOverlay?.scroll ?? 0, overlayMaxScroll)
  // A layout toggle, tab change or terminal resize can shrink the overlay below the
  // current scroll offset; clamp the stored offset too so the next key/wheel step starts
  // from the visible range instead of a stale position past the end.
  useEffect(() => {
    setDiffOverlay(current => {
      if (current === undefined) return current
      const clamped = Math.max(0, Math.min(overlayMaxScroll, current.scroll))
      return clamped === current.scroll ? current : { ...current, scroll: clamped }
    })
  }, [overlayMaxScroll, diffOverlay?.layout, diffOverlay?.tab])
  // The generic profile overlay uses the same header/body/footer geometry and viewport as
  // `/diff`; its lines are memoised on the spec, tab and width so a busy tick never
  // re-renders a large read-only view.
  const profileOverlayLines = useMemo(
    () => (profileOverlay === undefined
      ? []
      : profileOverlayTabLines(profileOverlay.spec, profileOverlay.tabIndex, width)),
    [profileOverlay?.spec, profileOverlay?.tabIndex, width],
  )
  const profileOverlayMaxScroll = maxOverlayScroll(profileOverlayLines.length, overlayViewport)
  const profileOverlayScroll = clampOverlayScroll(profileOverlay?.scroll ?? 0, profileOverlayLines.length, overlayViewport)
  // A reload, tab switch or resize can shrink the overlay below its stored offset: clamp
  // it in state too so the next scroll step starts from the visible range.
  useEffect(() => {
    setProfileOverlay(current => {
      if (current === undefined) return current
      const clamped = clampOverlayScroll(current.scroll, profileOverlayLines.length, overlayViewport)
      return clamped === current.scroll ? current : { ...current, scroll: clamped }
    })
  }, [profileOverlayMaxScroll, profileOverlay?.spec, profileOverlay?.tabIndex])
  const showFlash = (text: string, seconds = 4): void => { setFlash({ text, until: Date.now() + seconds * 1000 }) }

  /** Shift+Tab: cycle the session's permission preset without touching the composer. */
  const cyclePermissionFromKeyboard = (): void => {
    const live = controller.getSnapshot()
    if (live.connecting === true) {
      showFlash('Connecting…', 2)
      return
    }
    if (!live.bridgeMethods.includes(BRIDGE_METHODS.sessionSetPermission)) {
      showFlash('Permission presets unavailable here', 2)
      return
    }
    const cyclePermission = (controller as Partial<SessionController>).cyclePermission
    if (typeof cyclePermission !== 'function') {
      showFlash('Permission presets unavailable here', 2)
      return
    }
    let pending: Promise<{ preset: string; label: string } | undefined>
    try {
      pending = Promise.resolve(cyclePermission.call(controller))
    } catch (error) {
      showFlash('Permission switch failed', 3)
      controller.addNotice(`permission switch failed: ${typeError(error)}`, 'err')
      return
    }
    void pending.then((result) => {
      if (result === undefined) {
        showFlash('Permission presets unavailable here', 2)
        return
      }
      showFlash(`Permission: ${result.label}`, 2)
    }, (error: unknown) => {
      showFlash('Permission switch failed', 3)
      controller.addNotice(`permission switch failed: ${typeError(error)}`, 'err')
    })
  }

  /**
   * Drop a controller hint once the user acts on it. `state.hint` is set by refusals
   * (`still running`, `switching session`), so it belongs to that moment only — typing,
   * Esc or a submit means the user has moved on and the footer should go back to its
   * normal hint instead of showing a stale refusal forever.
   */
  const clearHint = (): void => {
    if (state.hint.length > 0) controller.setHint('')
  }

  /**
   * Abort every in-flight local `!<command>`. Returns true when at least one was running,
   * so a key handler can claim Esc/Ctrl+C for the shell instead of the turn.
   */
  const abortRunningShells = (): boolean => {
    if (runningShells.current.size === 0) return false
    for (const shell of [...runningShells.current.values()]) {
      try { shell.abort() } catch { /* an abort observer never blocks the key */ }
    }
    return true
  }

  const quit = (): void => {
    // Leaving the TUI must not leave a `!<command>` running behind it: its process group
    // is killed by the abort, and the card still settles once the app has gone.
    abortRunningShells()
    void controller.close().finally(() => { exit() })
  }

  /**
   * Ctrl+G: hand the prompt draft to `$VISUAL`/`$EDITOR` and read the result back.
   *
   * Ink's `suspendTerminal` owns the input handover: it flushes and erases the current
   * frame, gives stdin back to the terminal — raw mode off and bracketed paste off,
   * synchronously — runs the (async) editor, then reclaims input and repaints from
   * scratch. That is what actually puts the editor on a cooked terminal: the ref-counted
   * `setRawMode(false)` defers its teardown to a microtask, which a blocking `spawnSync`
   * never let run, so the editor used to inherit a raw terminal.
   *
   * What Ink does not own, `suspend`/`resume` hand over: the App's own SGR mouse `stdin`
   * 'data' listener (which would otherwise keep libuv reading fd 0 alongside the editor and
   * steal its keystrokes), mouse reporting, the alternate screen this UI entered itself, and
   * bracketed paste for render modes Ink does not manage. `mouseTracking.current` is
   * deliberately left alone — `resume` needs it to turn mouse reporting back on.
   */
  const openExternalEditor = (draftOverride?: string): void => {
    // The TUI is already tearing down (a fatal signal arrived): handing the terminal to an
    // editor now would only fight the shutdown for it.
    if (isTuiExiting() || editorOpen.current) return
    editorOpen.current = true
    let suspended = false
    /** Whether our `stdin` 'data' listener had the stream flowing before the editor took it. */
    let stdinWasFlowing = false
    /** True when suspend stopped the tty handle directly and resume must re-arm it. */
    let stoppedHandle = false
    // Ink types `stdin` as a web-style `ReadableStream`; the tty stream underneath carries
    // the flow controls a real terminal handover needs.
    const flowStdin = stdin as unknown as {
      readableFlowing?: boolean | null
      pause?: () => void
      resume?: () => void
    }
    const handle = stdin as unknown as {
      _handle?: { readStop?: () => void; readStart?: () => void }
      _readableState?: { reading?: boolean }
    }
    const suspend = (): void => {
      if (suspended) return
      suspended = true
      // Hand stdin back to the terminal for real: our SGR mouse 'data' listener put stdin
      // into flowing mode, and detaching Ink's 'readable' reader alone leaves libuv reading
      // fd 0 in parallel with the editor child — stealing about half its keystrokes. Detach
      // the listener and pause the stream so the editor owns the tty alone.
      stdinWasFlowing = flowStdin.readableFlowing === true
      mouseInputRef.current?.detach()
      try {
        flowStdin.pause?.()
      } catch { /* pausing a closed stdin is best effort */ }
      // `Socket.prototype.pause()` is a no-op when the stream is not flowing (Ink keeps
      // stdin in paused 'readable' mode) and never calls `_handle.readStop()`, so libuv
      // would keep `uv_read_start(0)` armed and the child editor would lose keystrokes to
      // the parent reading fd 0. Stop the handle directly as well.
      try {
        if (handle._handle?.readStop !== undefined) {
          handle._handle.readStop()
          stoppedHandle = true
        }
      } catch { /* stopping a closed handle is best effort */ }
      if (mouseTracking.current) process.stdout.write(MOUSE_TRACKING_OFF)
      process.stdout.write(PASTE_MODE_OFF)
      if (fullscreen) process.stdout.write(EDITOR_LEAVE_SCREEN)
    }
    const resume = (): void => {
      if (!suspended) return
      suspended = false
      // A fatal signal (`SIGTERM`/`SIGHUP`) can arrive while the editor owns the terminal:
      // the TUI then writes its own `\x1b[?1049l`, closes and exits. Restoring the terminal
      // now — re-entering the alternate screen (`1049h`), re-enabling mouse reporting or
      // bracketed paste, repainting the frame — would UNDO that teardown and leave the user's
      // terminal sitting on the alternate screen with no TUI left to leave it. The terminal
      // is being handed back to the shell: restore nothing and write nothing.
      if (isTuiExiting()) return
      if (fullscreen) process.stdout.write(EDITOR_ENTER_SCREEN)
      if (mouseTracking.current) process.stdout.write(MOUSE_TRACKING_ON)
      process.stdout.write(PASTE_MODE_ON)
      // Hand stdin back to the TUI: re-attach the mouse listener and, when the stream was
      // flowing before the editor, let it flow again. When it was in Ink's paused 'readable'
      // mode instead, Ink re-attaches that reader right after this returns, which resumes
      // reading fd 0 without forcing the stream into flowing mode behind its back.
      mouseInputRef.current?.attach()
      // `readStop()` left Node's `_readableState.reading` true, so neither the 'data'
      // listener nor Ink's reader calls `_handle.readStart()` on the way back: libuv would
      // stay stopped and post-Ctrl+G stdin would be frozen. Re-arm the handle ourselves, but
      // only while Node still thinks a read is pending — otherwise the socket is flowing
      // again (its own resume re-arms it) and a second readStart would race it.
      if (stoppedHandle) {
        stoppedHandle = false
        if (handle._readableState?.reading === true && handle._handle?.readStart !== undefined) {
          try {
            handle._handle.readStart()
          } catch { /* re-arming a closed handle is best effort */ }
        }
      }
      if (stdinWasFlowing) {
        try {
          flowStdin.resume?.()
        } catch { /* resuming a closed stdin is best effort */ }
      }
      // A crisp repaint: the editor painted over everything this screen owned.
      setTick(value => value + 1)
    }
    void (async () => {
      try {
        // Ctrl+G arrives inside Ink's `handleReadable` loop (`while ((chunk = stdin.read())
        // !== null)`). Suspending the terminal synchronously from that loop still lets Ink
        // run its next iteration — one more `stdin.read()` → `Socket._read()` →
        // `tryReadStart()`, which re-arms `uv_read_start(0)` behind the editor child's back
        // and steals a keystroke. Yield one turn first so the loop has exited before
        // `suspendTerminal` takes the terminal.
        await new Promise<void>(resolve => { setImmediate(resolve) })
        // Shutdown began during that yield: do not touch the terminal at all.
        if (isTuiExiting()) return
        // A folded paste is handed over verbatim: the editor edits the pasted text itself,
        // not the one-line pill that stands for it in the prompt. A caller that just applied
        // an edit to the draft in this same chunk (coalesced `ab\x07cd`) passes the resulting
        // text directly — the render's `input` would still be the pre-edit draft — but that
        // text still carries any pill it kept, so it is expanded here too: skipping the
        // expansion would open the editor on the literal `[Pasted #N · M lines]` token and
        // the paste would be lost the moment the editor saved.
        const draft = expandPastePills(draftOverride ?? ui.get().input, pasteStore.current)
        // `suspendTerminal`'s callback is typed `void | Promise<void>`: the result is carried
        // out through a local rather than the callback's return value.
        let result: Awaited<ReturnType<typeof editExternal>> | undefined
        await suspendTerminal(async () => {
          result = await editExternal(draft, { cwd: state.cwd, suspend, resume })
          // A fatal signal tore the TUI down while the editor owned the terminal: Ink's
          // `suspendTerminal` runs `endSuspend()` in its `finally`, which re-enters the
          // alternate screen and repaints a full frame — over the shell screen and into its
          // scrollback, on top of a teardown that already left the alt screen. Park here so
          // the callback never returns and `endSuspend()` never runs.
          if (isTuiExiting()) await new Promise<never>(() => {})
        })
        if (result === undefined) return
        // A fatal signal tore the TUI down while the editor was open (the editor child was
        // terminated for it): the terminal is already back with the shell, so a notice, flash
        // or restored draft would only paint over a screen that no longer exists.
        if (isTuiExiting()) return
        if (!result.ok) {
          // The draft stays exactly as it was: a failed editor must never eat what was typed.
          controller.addNotice(`Editor failed (${result.editor ?? 'editor'}): ${result.error}`, 'err')
          return
        }
        if (!result.changed) {
          showFlash(`Unchanged (${result.editor})`, 2)
          return
        }
        // The editor replacement is one undo point; any pill it replaced stays stored while
        // that undo snapshot references it, then pruning drops all unneeded payloads.
        const beforeEditor = draftSnapshot()
        if (beforeEditor.value !== result.text || beforeEditor.cursor !== result.text.length) {
          undoStack.current.record(beforeEditor)
        }
        clearPasteStore()
        setDraft(result.text)
        prunePasteStore(result.text)
        pruneImageStore(result.text)
        draftImages.current = undefined
        setMenuDismissed(false)
        setMentionDismissed(false)
        updateHistoryIndex(null)
        setAnchor(null)
        lastEsc.current = undefined
        clearHint()
        showFlash(`Edited in ${result.editor}`, 2)
      } catch (error) {
        // A runner or suspension that threw past its own guarantees still yields a notice.
        controller.addNotice(`Editor failed: ${typeError(error)}`, 'err')
      } finally {
        // The terminal always comes back, even when the editor (or the suspension) threw.
        resume()
        editorOpen.current = false
      }
    })()
  }

  const remember = (text: string): void => {
    setHistory(current => current[current.length - 1] === text ? current : [...current, text].slice(-200))
    // History is a convenience: a state dir that cannot be written must never
    // stop the prompt from being sent. Warn once, then keep it in memory only.
    const written = appendHistory(text, profileName)
    if (!written.ok && !historyWarned.current) {
      historyWarned.current = true
      controller.addNotice(`prompt history is not writable (${written.error ?? 'unknown error'}) — this session keeps it in memory only`, 'warn')
    }
  }

  /** `/copy [n|code]`: the reply the arguments name, put on the clipboard. */
  const copyArgs = (args: string): void => {
    const resolved = assistantReplyText(state.items, args)
    if (!resolved.ok) { controller.addInfo([[{ text: resolved.notice, dim: true }]]); return }
    process.stdout.write(`\x1b]52;c;${Buffer.from(resolved.text).toString('base64')}\x07`)
    showFlash(resolved.flash, 2)
  }

  const openModelPicker = async (): Promise<void> => {
    const token = beginAsyncPicker()
    try {
      const catalog = await controller.catalog()
      // A cancelled or superseded load (Escape while loading, a synchronous picker, another
      // opener) no longer owns the token: its answer is ignored (v0.6.6 G01).
      if (ui.get().pendingPickerToken !== token) return
      const rowsModel: PickerRow[] = catalog.models.map(model => ({
        label: `${model.provider}/${model.id}`,
        ...(model.description !== undefined ? { detail: model.description } : model.name !== model.id ? { detail: model.name } : {}),
        value: `${model.provider}\u0000${model.id}`,
      }))
      if (rowsModel.length === 0) {
        if (!clearPendingPicker(token)) return
        controller.addInfo([[{ text: 'No models: the service lists none.', dim: true }]])
        return
      }
      const currentValue = `${state.route.provider}\u0000${state.route.model}`
      const initial = Math.max(0, rowsModel.findIndex(row => row.value === currentValue))
      setPicker({
        action: 'model', title: 'Model',
        subtitle: 'Used for this session and new ones · type a name the list does not have to use it',
        rows: rowsModel, index: initial, filter: '', filterable: true, allowTyped: true,
      })
    } catch (error) {
      if (!clearPendingPicker(token)) return
      controller.addNotice(`model list failed: ${typeError(error)}`, 'err')
    }
  }

  const openEffortPicker = async (): Promise<void> => {
    const token = beginAsyncPicker()
    try {
      const info = await controller.modelInfo()
      if (ui.get().pendingPickerToken !== token) return
      const offered = info.reasoningEfforts
      if (offered.length === 0) {
        if (!clearPendingPicker(token)) return
        controller.addInfo([[{ text: `The reasoning effort of ${state.route.model} cannot be set.`, dim: true }]])
        return
      }
      const ids = offered.map(effort => effort.id)
      const rowsEffort: PickerRow[] = offered.map(effort => ({
        label: effortLabel(effort.id, ids),
        ...(effort.id === state.route.reasoningEffort ? { detail: 'current' } : effort.description !== undefined ? { detail: effort.description } : {}),
        value: effort.id,
      }))
      const current = rowsEffort.findIndex(row => row.value === state.route.reasoningEffort)
      setPicker({ action: 'effort', title: 'Reasoning effort', rows: rowsEffort, index: Math.max(0, current), filter: '', filterable: false })
    } catch (error) {
      if (!clearPendingPicker(token)) return
      controller.addNotice(`effort list failed: ${typeError(error)}`, 'err')
    }
  }

  const openThinkingPicker = (): void => {
    const modes: ThinkingMode[] = ['titles', 'full', 'off']
    setPicker({
      action: 'thinking', title: 'Reasoning summaries',
      rows: modes.map(mode => ({ label: mode, detail: THINKING_ABOUT[mode], value: mode })),
      index: Math.max(0, modes.indexOf(state.thinking)),
      filter: '', filterable: false,
    })
  }

  // ---- preferences (`/theme`, `/config`, `/thinking`, `/mouse`) ----------------------------------------------- //
  /** Warned once per mount when the preferences file could not be written. */
  const prefsWarned = useRef(false)
  /**
   * Apply one preference change to the live store and persist only that changed key.
   *
   * The synchronous snapshot update keeps coalesced stdin chunks building on the change
   * the previous key just made (v0.6.4 L01). Only `overrides` reaches
   * `persistPreferences`: a changed row never dumps the other startup-resolved values
   * into `preferences.json` (which would shadow `config.toml [ui]` defaults) and never
   * persists the session-ephemeral `Ctrl+O` `expanded` state. `theme` is written only
   * when the user changes it, so no `DSH_TUI_THEME` guard is needed here. A write failure
   * warns once and never interrupts.
   */
  const persistPrefs = (overrides: Partial<TuiPreferences>): { ok: boolean; error?: string } => {
    setPrefs(overrides)
    const result = persistPreferences(overrides)
    if (result?.ok !== true && !prefsWarned.current) {
      prefsWarned.current = true
      controller.addNotice(`preferences not saved: ${result?.error ?? 'unknown error'}`, 'warn')
    }
    return result ?? { ok: true }
  }

  const themeLabel = (pref: ThemePreference): string => (pref === 'auto' ? `auto (${detectedTheme})` : pref)

  const applyTheme = (next: ThemePreference): void => {
    // Committing ends any live preview: the saved choice is now the effective one, so the
    // repaint that follows the flash paints the committed palette, not the highlighted row.
    setPreviewTheme(undefined)
    persistPrefs({ theme: next })
    showFlash(`Theme: ${themeLabel(next)}`, 2)
  }

  /**
   * The `/theme` picker's rows: `auto`, then the whole registry in catalog order (the 14
   * curated built-ins plus any custom `config.toml` themes) with display name, id,
   * description, polarity and an `active` marker on the committed preference. The marker
   * leads the detail so a narrow terminal's clamp can never cut it off.
   */
  /**
   * The committed preference as a canonical registry id: `auto` stays `auto`, an alias
   * (`terminal`) or a differently-cased or spacey spelling (`TOKYO-NIGHT`) resolves to the
   * id it names, and a deleted/unknown id settles on `auto` the way the palette does.
   */
  const committedThemeId = (): string => {
    if (themePref.trim().toLowerCase() === 'auto') return 'auto'
    return findTheme(themePref, registry)?.id ?? 'auto'
  }

  const themeRows = (): PickerRow[] => {
    const committed = committedThemeId()
    const autoDetail = committed === 'auto' ? 'active · follow the terminal background' : 'follow the terminal background'
    const rows: PickerRow[] = [
      { label: `Auto (terminal: ${detectedTheme})`, detail: autoDetail, value: 'auto' },
    ]
    for (const entry of registry) {
      const active = committed === entry.id ? 'active · ' : ''
      rows.push({
        label: entry.name,
        detail: `${active}${entry.id} · ${entry.description} · ${entry.polarity}`,
        value: entry.id,
      })
    }
    return rows
  }

  const openThemePicker = (): void => {
    const rows = themeRows()
    const committed = committedThemeId()
    const current = rows.findIndex(row => row.value === committed)
    setPicker({
      action: 'theme', title: 'Theme',
      subtitle: 'the transcript previews the highlighted palette · enter saves · esc reverts',
      rows,
      index: Math.max(0, current),
      filter: '', filterable: true,
    })
  }

  /** The `/config` panel's rows, read fresh on every render so a toggle shows up immediately. */
  const configRows = (): PickerRow[] => [
    { label: 'Theme', detail: themeLabel(themePref), value: 'theme' },
    { label: 'Turn rail', detail: railStyle, value: 'rail' },
    { label: 'Timeline rail', detail: timelineRailMode, value: 'timelineRail' },
    { label: 'Header banner', detail: bannerStyle, value: 'banner' },
    { label: 'Density', detail: density, value: 'density' },
    { label: 'Footer', detail: footerStyle, value: 'footer' },
    { label: 'Thinking', detail: state.thinking, value: 'thinking' },
    { label: 'Tool output', detail: expanded ? 'expanded' : 'compact', value: 'expanded' },
    {
      label: 'Mouse capture',
      detail: fullscreen ? (mousePref ? 'on' : 'off') : 'fullscreen only',
      value: 'mouse',
    },
    {
      label: 'Notifications',
      detail: notifyModeDetail(uiState.prefs.notify, notificationOptions?.env ?? process.env),
      value: 'notify',
    },
    { label: 'Timestamps', detail: uiState.prefs.timestamps ? 'on' : 'off', value: 'timestamps' },
  ]

  const openConfigPicker = (): void => {
    setPicker({
      action: 'config', title: 'Preferences',
      subtitle: 'select a row to change it · esc closes',
      rows: configRows(), index: 0, filter: '', filterable: false,
    })
  }

  /**
   * Cycle one fixed-enum `/config` row from the synchronous snapshot (`ui.get().prefs`):
   * two Enters in one stdin write step twice instead of re-applying the painted value
   * (v0.6.4 L01), and only the changed key is persisted.
   */
  const cycleConfigPref = <V extends string>(
    key: 'rail' | 'timelineRail' | 'banner' | 'density' | 'footer' | 'notify',
    values: readonly V[],
    label: string,
  ): void => {
    const next = cycleValue(values, ui.get().prefs[key] as V)
    persistPrefs({ [key]: next } as Partial<TuiPreferences>)
    showFlash(`${label}: ${next}`, 2)
  }

  /**
   * Apply one mouse-capture toggle from either `/mouse` or the `/config` Mouse capture row:
   * persist the preference, write the terminal reporting sequence, and clear any active
   * selection when capture is turned off.
   */
  const applyMouseCapture = (next: boolean): void => {
    persistPrefs({ mouse: next })
    mouseTracking.current = next
    process.stdout.write(next ? MOUSE_TRACKING_ON : MOUSE_TRACKING_OFF)
    if (!next) { setSelection(undefined); selectionGesture.current = undefined }
  }

  /** The `/config` panel's Enter actions keyed by row value. */
  const configActions: Record<string, () => void> = {
    theme: openThemePicker,
    rail: () => cycleConfigPref('rail', TURN_RAIL_STYLES, 'Turn rail'),
    timelineRail: () => cycleConfigPref('timelineRail', TIMELINE_RAIL_MODES, 'Timeline rail'),
    banner: () => cycleConfigPref('banner', BANNER_STYLES, 'Header banner'),
    density: () => cycleConfigPref('density', DENSITY_STYLES, 'Density'),
    footer: () => cycleConfigPref('footer', FOOTER_STYLES, 'Footer'),
    thinking: () => {
      const modes: ThinkingMode[] = ['titles', 'full', 'off']
      const next = modes[(modes.indexOf(ui.get().prefs.thinking) + 1) % modes.length] ?? 'titles'
      controller.setThinking(next)
      persistPrefs({ thinking: next })
      showFlash(`Reasoning summaries: ${next}`, 2)
    },
    expanded: () => {
      const next = !ui.get().prefs.expanded
      persistPrefs({ expanded: next })
      showFlash(next ? 'Tool output: expanded' : 'Tool output: compact', 2)
    },
    mouse: () => {
      if (!fullscreen) {
        showFlash('Mouse capture is only available in fullscreen mode', 2)
        return
      }
      const next = !ui.get().prefs.mouse
      applyMouseCapture(next)
      showFlash(next ? 'Mouse capture: on' : 'Mouse capture: off', 2)
    },
    notify: () => cycleConfigPref('notify', NOTIFY_MODES, 'Notifications'),
    timestamps: () => {
      const next = !ui.get().prefs.timestamps
      persistPrefs({ timestamps: next })
      showFlash(`Timestamps: ${next ? 'on' : 'off'}`, 2)
    },
  }

  const openPresetPicker = async (): Promise<void> => {
    const token = beginAsyncPicker()
    try {
      const list = await controller.listPresets()
      if (ui.get().pendingPickerToken !== token) return
      const rows: PickerRow[] = list.presets.map(preset => {
        const display = preset.name !== undefined && preset.name.length > 0 && preset.name !== preset.id
          ? `${preset.name} (${preset.id})`
          : preset.id
        const detail = preset.broken !== undefined
          ? `broken: ${preset.broken}`
          : [preset.isDefault ? 'default' : '', preset.description ?? ''].filter(part => part.length > 0).join(' · ')
        return { label: display, ...(detail.length === 0 ? {} : { detail }), value: preset.id }
      })
      if (rows.length === 0) {
        if (!clearPendingPicker(token)) return
        controller.addInfo([[{ text: 'No agent presets are offered here.', dim: true }]])
        return
      }
      const currentId = list.current ?? state.preset
      const current = rows.findIndex(row => row.value === currentId)
      setPicker({
        action: 'preset', title: 'Agent preset',
        subtitle: 'tools and prompt for this session · fixed once the first turn starts',
        rows, index: Math.max(0, current), filter: '', filterable: true,
      })
    } catch (error) {
      if (!clearPendingPicker(token)) return
      controller.addNotice(`preset list failed: ${typeError(error)}`, 'err')
    }
  }

  const openPermissionPicker = async (): Promise<void> => {
    const token = beginAsyncPicker()
    try {
      const catalog = await controller.permissionCatalog()
      if (ui.get().pendingPickerToken !== token) return
      const rows: PickerRow[] = catalog.options.map(option => ({
        label: option.name.length > 0 ? option.name : option.value,
        ...(option.description === undefined ? {} : { detail: option.description }),
        value: option.value,
      }))
      if (rows.length === 0) {
        if (!clearPendingPicker(token)) return
        controller.addInfo([[{ text: 'No permission presets are offered here.', dim: true }]])
        return
      }
      const current = catalog.options.findIndex(option => option.value === state.permissionPreset)
      setPicker({
        action: 'permission', title: 'Permission preset',
        subtitle: 'used for this session',
        rows, index: Math.max(0, current), filter: '', filterable: true,
      })
    } catch (error) {
      if (!clearPendingPicker(token)) return
      controller.addNotice(`permission list failed: ${typeError(error)}`, 'err')
    }
  }

  /** The row value currently banded in a picker (used to keep the selection stable on refresh). */
  const pluginPickerSelectedValue = (pickerNow: Picker): string | undefined => {
    const rows = effectiveRows(pickerNow)
    return rows[pickerNow.index]?.value
  }

  /** Show a contextual hint on the open plugins picker (or its confirm step) without closing it. */
  const setPluginsPickerHint = (hint: PluginHint): void => {
    updatePluginsUi({ hint })
    const live = ui.get().picker
    if (live === undefined || (live.action !== 'plugins' && live.action !== 'plugin-confirm')) return
    setPicker({ ...live, hint: hint.text, hintTone: hint.tone })
  }

  /**
   * Replace the open `/plugins` picker's rows from a fresh listing, preserving the
   * selected row value (so a pinned restart banner or a reorder keeps the selection
   * stable) and any filter. A confirmed disable reopens the picker from its confirm step.
   */
  const updatePluginsPickerRows = (
    list: PluginsListResult,
    options: {
      hint?: PluginHint
      restartPending?: boolean
      preferredValue?: string
      reopen?: boolean
      filter?: string
    } = {},
  ): void => {
    pluginsListRef.current = list
    const nextUi = updatePluginsUi({
      ...(options.restartPending === undefined ? {} : { restartPending: options.restartPending }),
      hint: options.hint,
    })
    const rows = pluginPickerRows(list, {
      showCore: nextUi.showCore,
      restartPending: nextUi.restartPending,
      sort: nextUi.sort,
    })
    const subtitle = pluginsPickerSubtitle(list, { restartPending: nextUi.restartPending, sort: nextUi.sort })
    const hintFields = options.hint === undefined
      ? { hint: undefined, hintTone: undefined }
      : { hint: options.hint.text, hintTone: options.hint.tone }
    const live = ui.get().picker
    if (live !== undefined && live.action === 'plugins') {
      const preferred = options.preferredValue ?? pluginPickerSelectedValue(live)
      const filter = options.filter ?? live.filter
      const nextPicker: Picker = { ...live, rows, subtitle, ...hintFields, filter }
      const found = preferred === undefined
        ? -1
        : pickerShown(nextPicker).find(index => rows[index]?.value === preferred) ?? -1
      const index = found >= 0 ? found : pickerShown(nextPicker)[0] ?? Math.max(0, Math.min(live.index, Math.max(0, rows.length - 1)))
      setPicker({ ...nextPicker, index })
      return
    }
    if (options.reopen === true && live?.action === 'plugin-confirm') {
      const found = options.preferredValue === undefined
        ? -1
        : rows.findIndex(row => row.value === options.preferredValue)
      setPicker({
        action: 'plugins', title: 'Plugins', subtitle, rows,
        index: found >= 0 ? found : 0,
        filter: options.filter ?? '',
        filterable: true,
        ...hintFields,
      })
    }
  }

  /**
   * Apply one plugin/bundle toggle: busy guard, RPC, and the result-driven picker
   * refresh/hint (live apply, restart-required banner, overridden warning, or error hint).
   */
  const runPluginToggle = async (options: {
    kind: 'plugin' | 'bundle'
    targetId: string
    displayId: string
    enabled: boolean
    confirm?: boolean
    preferredValue?: string
    reopen?: boolean
    filter?: string
  }): Promise<void> => {
    if (pluginToggleInFlightRef.current) {
      setPluginsPickerHint({ text: 'Applying plugin change…', tone: 'dim' })
      return
    }
    const liveState = controller.getSnapshot()
    if (liveState.inFlight || liveState.status === 'running') {
      setPluginsPickerHint({ text: pluginBusyHint(), tone: 'warn' })
      return
    }
    pluginToggleInFlightRef.current = true
    try {
      let result: PluginMutationResult
      try {
        result = options.kind === 'plugin'
          ? await controller.setPluginEnabled(
              options.targetId,
              options.enabled,
              options.confirm === undefined ? {} : { confirm: options.confirm },
            )
          : await controller.setBundleEnabled(options.targetId, options.enabled)
      } catch (error) {
        setPluginsPickerHint({
          text: pluginMutationHint({
            id: options.displayId,
            enabled: options.enabled,
            application: 'failed',
            error: typeError(error),
          }).text,
          tone: 'err',
        })
        return
      }
      const application = result.application
      if (application === 'applied' || application === 'restart-required' || application === 'overridden') {
        const restartPending = pluginsUiRef.current.restartPending || application === 'restart-required'
        const hint = pluginMutationHint({
          id: options.displayId,
          enabled: options.enabled,
          application,
          ...(result.restartReason === undefined ? {} : { restartReason: result.restartReason }),
          ...(result.error === undefined ? {} : { error: result.error }),
        })
        let list: PluginsListResult
        try {
          list = await controller.listPlugins()
        } catch (error) {
          const refreshHint: PluginHint = {
            text: `Refresh failed: ${pluginFailureHint(error)}`,
            tone: 'err',
          }
          updatePluginsUi({ restartPending, hint: refreshHint })
          setPluginsPickerHint(refreshHint)
          return
        }
        updatePluginsPickerRows(list, {
          hint,
          restartPending,
          ...(options.preferredValue === undefined ? {} : { preferredValue: options.preferredValue }),
          ...(options.reopen === true ? { reopen: true } : {}),
          // A saved change pins the restart action; clear a search filter that would hide it
          // (keeping the selection on the toggled row) so the action stays visible.
          ...(application === 'restart-required' ? { filter: '' } : options.filter === undefined ? {} : { filter: options.filter }),
        })
        return
      }
      setPluginsPickerHint(pluginMutationHint({
        id: options.displayId,
        enabled: options.enabled,
        application,
        ...(result.restartReason === undefined ? {} : { restartReason: result.restartReason }),
        ...(result.error === undefined ? {} : { error: result.error }),
      }))
    } finally {
      pluginToggleInFlightRef.current = false
    }
  }

  /** `/plugins`: fetch the current listing asynchronously and open the interactive picker. */
  const openPluginsPicker = async (): Promise<void> => {
    const liveState = controller.getSnapshot()
    if (!liveState.bridgeMethods.includes(BRIDGE_METHODS.pluginsList)) {
      controller.addNotice('plugins needs the plugins/list capability in this profile', 'warn')
      return
    }
    const token = beginAsyncPicker()
    try {
      const list = await controller.listPlugins()
      if (ui.get().pendingPickerToken !== token) return
      if (!clearPendingPicker(token)) return
      pluginsListRef.current = list
      const restartPending = pluginsUiRef.current.restartPending
      const sort: PluginSortMode = 'status'
      updatePluginsUi({ showCore: false, restartPending, sort, hint: undefined })
      const rows = pluginPickerRows(list, { showCore: false, restartPending, sort })
      setPicker({
        action: 'plugins', title: 'Plugins',
        subtitle: pluginsPickerSubtitle(list, { restartPending, sort }),
        rows, index: 0, filter: '', filterable: true,
      })
    } catch (error) {
      if (!clearPendingPicker(token)) return
      controller.addNotice(`plugin list failed: ${typeError(error)}`, 'err')
    }
  }

  /**
   * The searchable session picker behind `/resume`, `/sessions`, `/delete` and bare
   * `--resume`. Rows follow fork lineage (children indented under on-page parents, an
   * off-page parent tagged `fork of <id8>`); `sessionAction: 'delete'` excludes the
   * active session and turns a selected row into a delete confirmation instead of a resume.
   */
  const openSessionsPicker = async (
    heading: string,
    options: { sessionAction?: 'resume' | 'delete' } = {},
  ): Promise<void> => {
    const token = beginAsyncPicker()
    const sessionAction = options.sessionAction ?? 'resume'
    try {
      const loaded = await controller.listSessions({ cwd: state.cwd, limit: SESSION_SEARCH_DEFAULT_LIMIT })
      if (ui.get().pendingPickerToken !== token) return
      const sessions = sessionAction === 'delete'
        ? loaded.filter(session => session.sessionId !== state.sessionId)
        : loaded
      const ordered = orderSessionsByLineage(sessions)
      const rows: PickerRow[] = ordered.map(({ session, prefix, offPageParent }) => {
        const current = session.sessionId === state.sessionId
        const title = session.title ?? session.preview ?? '(untitled)'
        const label = `${prefix}${title}${current ? '  (current)' : ''}`
        const baseDetail = `${session.live ? 'live · ' : ''}${session.sessionId.slice(0, 8)} · ${whenLabel(session.updatedAt ?? session.createdAt)}`
        const detail = offPageParent === undefined ? baseDetail : `${baseDetail} · ${sessionForkOfTag(offPageParent)}`
        const keywords = [session.title ?? '', session.preview ?? '', session.sessionId, session.parentSession ?? '']
          .filter(part => part.length > 0).join(' ')
        return {
          label,
          detail,
          value: session.sessionId,
          keywords,
        }
      })
      if (rows.length === 0) {
        // A bridge with full-text search still opens the picker: an older session outside
        // the metadata page (or an empty page) may match once the user types a query.
        if (!state.bridgeMethods.includes(BRIDGE_METHODS.sessionSearch)) {
          if (!clearPendingPicker(token)) return
          controller.addInfo([[{
            text: sessionAction === 'delete'
              ? `No other sessions in ${state.cwd} to delete.`
              : `No earlier sessions in ${state.cwd}.`,
            dim: true,
          }]])
          return
        }
      }
      resetSessionSearchState()
      const deleteCapable = state.bridgeMethods.includes(BRIDGE_METHODS.sessionDelete)
      const subtitle = sessionAction === 'delete'
        ? `${state.cwd} · select a session to delete`
        : `${state.cwd} · newest first${deleteCapable ? ' · Ctrl+D delete' : ''}`
      sessionPickerBaseRef.current = { rows, subtitle }
      const firstOther = rows.findIndex(row => row.value !== state.sessionId)
      setPicker({
        action: 'session', title: heading,
        subtitle,
        rows, index: firstOther < 0 ? 0 : firstOther, filter: '', filterable: true,
        sessionAction,
      })
    } catch (error) {
      if (!clearPendingPicker(token)) return
      controller.addNotice(`session list failed: ${typeError(error)}`, 'err')
    }
  }

  /** The session title a listed picker row displays (strips tree markers/current marker). */
  const sessionTitleFromRow = (row: PickerRow): string => {
    const label = row.label
      .replace(/^(?:[│ ]*[├└]─ )+/u, '')
      .replace(/\s+\(current\)$/u, '')
      .trim()
    return label.length > 0 && label !== '(untitled)' ? label : ''
  }

  /** The always-confirm delete modal: Cancel is row 0 (the safe default), Delete row 1. */
  const openDeleteConfirm = (target: { sessionId: string; title?: string }): void => {
    const sessionId = typeof target.sessionId === 'string' ? target.sessionId.trim() : ''
    if (sessionId.length === 0) return
    const title = (target.title ?? '').replace(/\s+/g, ' ').trim()
    setPicker({
      action: 'delete-confirm',
      title: 'Delete session?',
      subtitle: `${title.length > 0 ? title : '(untitled)'} · ${sessionId.slice(0, 8)}`,
      rows: [
        { label: 'Cancel', detail: 'keep the session', value: 'cancel' },
        { label: 'Delete session', detail: 'remove stored history · cannot be undone', value: 'delete' },
      ],
      index: 0,
      filter: '',
      filterable: false,
      deleteTarget: { sessionId, title },
    })
  }

  /**
   * Ctrl+R: the prompt history as a filterable picker, newest first. Choosing a row fills
   * the prompt so it can be edited or sent again; a multi-line entry shows its first line
   * with the rest counted, so every row stays one clean line.
   */
  const openHistoryPicker = (): void => {
    const seen = new Set<string>()
    const rows: PickerRow[] = []
    for (let index = history.length - 1; index >= 0; index -= 1) {
      const entry = history[index]
      if (entry === undefined || entry.length === 0 || seen.has(entry)) continue
      seen.add(entry)
      const lines = entry.split('\n')
      const first = lines[0] ?? ''
      const label = lines.length > 1 ? `${first}  (+${lines.length - 1} lines)` : first
      rows.push({ label, value: entry })
    }
    if (rows.length === 0) {
      controller.addInfo([[{ text: 'No prompt history yet.', dim: true }]])
      return
    }
    const composer = ui.get().input
    const seed = composer.trim().length > 0 && !composer.includes('\n') ? composer.trim() : ''
    // A seeded filter starts its selection on the first entry it leaves visible, not on row
    // 0 of the unfiltered history (Round-5 U01).
    setPicker(pickerWithFilter({
      action: 'history', title: 'Prompt history',
      subtitle: 'newest first · type to filter · enter fills prompt',
      rows, index: 0, filter: '', filterable: true,
    }, seed))
  }

  /** A turn's prompt as one clean picker label. */
  const promptLabel = (text: string): string => {
    const first = (text.split('\n')[0] ?? '').replace(/\s+/g, ' ').trim()
    return first.length === 0 ? '(empty prompt)' : first
  }

  /**
   * Esc Esc on an idle, empty prompt: the completed turns newest first, so a rewind
   * stays a two-key gesture instead of a typed command. Picking one leads to the
   * second step, where the working tree is restored or left alone.
   */
  const openRewindPicker = (): void => {
    const targets = controller.rewindTargets?.() ?? []
    if (targets.length === 0) {
      showFlash('Nothing to rewind yet', 2)
      return
    }
    setRewindChoice(undefined)
    setPicker({
      action: 'rewind', title: 'Rewind to a turn',
      subtitle: 'newest first · the conversation goes back to before that turn',
      rows: targets.map(target => ({
        label: promptLabel(target.text),
        detail: `turn ${target.turn} · ${target.hasCheckpoint ? 'checkpoint ready' : 'conversation only'}`,
        value: String(target.turnsBack),
      })),
      index: 0, filter: '', filterable: false,
    })
  }

  useEffect(() => {
    if (startResumePicker) void openSessionsPicker('Resume a session')
    // only on mount: the CLI asked for the picker before any session is active
  }, [])

  const finishQuestionRow = (row: PickerRow): void => {
    // The synchronous flow, not the render closure: a coalesced key chunk arrives before
    // React re-renders, so reading the state here would answer with a stale checked list
    // and a stale question index (Round-5 U17).
    const flow = ui.get().question
    if (flow === undefined) return
    const pending = flow.pending
    const question = pending.questions[flow.index]
    if (question === undefined) return
    let answer: QuestionAnswer
    if (question.multiSelect === true) {
      if (row.value !== QUESTION_DONE) return
      answer = { id: question.id, selected: [...flow.checked] }
    } else if (row.value.startsWith('typed:')) {
      const custom = row.value.slice(6).trim()
      if (custom.length === 0) return
      answer = { id: question.id, selected: [], custom }
    } else if (row.value === QUESTION_DONE) {
      return
    } else {
      answer = { id: question.id, selected: [row.value] }
    }
    const answers = [...flow.answers, answer]
    const next = flow.index + 1
    const nextQuestion = pending.questions[next]
    if (nextQuestion !== undefined) {
      setLiveQuestion({ pending, index: next, answers, checked: [] })
      setPicker(questionPicker(nextQuestion, next, pending.questions.length, []))
      return
    }
    setLiveQuestion(undefined)
    setPicker(undefined)
    controller.answerQuestion(answers)
  }

  const toggleQuestionRow = (row: PickerRow): void => {
    const flow = ui.get().question
    if (flow === undefined) return
    const question = flow.pending.questions[flow.index]
    if (question === undefined) return
    if (row.value === QUESTION_DONE) { finishQuestionRow(row); return }
    // The tick is recorded in the ref first, so the next key of the same stdin chunk reads
    // the list with this box already ticked (Round-5 U17).
    const checked = flow.checked.includes(row.value)
      ? flow.checked.filter(value => value !== row.value)
      : [...flow.checked, row.value]
    setLiveQuestion({ ...flow, checked })
    setPicker(current => current === undefined || current.action !== 'question'
      ? current
      : { ...current, rows: questionRows(question, checked) })
  }

  /** What `/rewind` flashes: the child id leads, the inherited title follows. */
  const flashRewind = (
    info: { sessionId: string; title: string; turnsBack: number; treeRestored: boolean; conversationOnly?: boolean },
    conversationOnly = false,
  ): void => {
    const id = shortSessionId(info.sessionId)
    if (info.turnsBack === 0) {
      showFlash(`Restored the latest checkpoint in ${id}${info.treeRestored ? '' : ' (working tree not restored)'}`, 3)
      return
    }
    const label = info.title.length > 0 ? `${id} · ${info.title}` : id
    const turns = info.turnsBack === 1 ? '1 turn' : `${info.turnsBack} turns`
    // An intentional conversation-only rewind (asked for, or the adaptive fallback in a
    // directory that is not a git work tree) is not a failed restore: the controller
    // says which one happened with `conversationOnly`, so only an attempted restore
    // that failed keeps the "not restored" wording.
    const only = conversationOnly || info.conversationOnly === true
    const suffix = only
      ? ' · conversation only'
      : info.treeRestored ? '' : ' (working tree not restored)'
    showFlash(`Rewound ${turns} to ${label}${suffix}`, 3)
  }

  const choosePicker = async (current: Picker, row: PickerRow): Promise<void> => {
    if (current.action === 'profile') {
      // A profile's own picker: the core owns the chrome, the profile owns the choice.
      // The picker closes first, so `onSelect` may re-open it (e.g. a rescan).
      setPicker(undefined)
      await current.onSelect?.(row.value)
      return
    }
    if (current.action === 'approval') {
      // The request this row was chosen for: the modal that painted the choice names it,
      // and an action computed against a request that has since been replaced answers
      // nothing instead of the request now on screen (Round-4 T01).
      const approvalId = current.approvalId
      const live = controller.getSnapshot().pendingApproval
      if (approvalId === undefined || live === undefined || live.id !== approvalId) return
      // The full-command inspect view hides the choices behind the command: a confirmation
      // landing in the same tick `v` opened it — a pointer press/release or Enter — must not
      // answer the request the user is still inspecting (v0.6.4 H01). Read synchronously:
      // the painted `approvalInspect` state has not updated yet in that tick.
      const inspecting = ui.get().approvalInspect
      if (inspecting.id === approvalId && inspecting.open && approvalPreviewRowsRef.current > 0) return
      // A profile may add its own choices (Flare's `Allow for session`) and handles
      // them itself; anything else is one of the protocol's outcomes. The id rides along
      // into the profile hook so a grant that awaited the bridge still answers the request
      // the user actually chose for.
      if (profile?.approval?.handleApprovalChoice !== undefined
        && await profile.approval.handleApprovalChoice(row.value, controller, approvalId)) return
      controller.answerApproval(row.value as ApprovalOutcome, approvalId)
      return
    }
    if (current.action === 'question') {
      // The live flow, not the render closure: a coalesced Enter+Down+Enter chunk reaches
      // this before React re-renders (Round-5 U17).
      const flow = ui.get().question
      const question = flow?.pending.questions[flow.index]
      if (question?.multiSelect === true) toggleQuestionRow(row)
      else finishQuestionRow(row)
      return
    }
    if (current.action === 'session') {
      if (current.sessionAction === 'delete') {
        if (row.value === state.sessionId) {
          showFlash('Cannot delete the active session', 3)
          return
        }
        openDeleteConfirm({ sessionId: row.value, title: sessionTitleFromRow(row) })
        return
      }
      setPicker(undefined)
      if (row.value === state.sessionId) {
        showFlash('Already in that session', 2)
        return
      }
      try {
        const info = await controller.resumeSession(row.value)
        showFlash(info.title.length > 0 ? `Resumed ${info.title}` : `Resumed ${info.sessionId.slice(0, 8)}`, 3)
      } catch (error) {
        controller.addNotice(`resume failed: ${typeError(error)}`, 'err')
      }
      return
    }
    if (current.action === 'delete-confirm') {
      const target = current.deleteTarget
      setPicker(undefined)
      if (target === undefined || row.value !== 'delete') return
      try {
        const result = await controller.deleteSession(target.sessionId)
        const shortId = result.sessionId.slice(0, 8)
        const label = target.title.length > 0 ? `${target.title} (${shortId})` : shortId
        controller.addNotice(`Deleted session ${label}`, 'dim')
        showFlash(`Deleted ${shortId}`, 3)
      } catch (error) {
        controller.addNotice(`delete failed: ${typeError(error)}`, 'err')
      }
      return
    }
    if (current.action === 'plugin-confirm') {
      const target = current.pluginTarget
      if (target === undefined || row.value !== 'disable') {
        setPicker(undefined)
        return
      }
      const displayId = target.displayId ?? target.entryId
      await runPluginToggle({
        kind: 'plugin',
        targetId: target.entryId,
        displayId,
        enabled: false,
        confirm: true,
        preferredValue: pluginPickerValueForPlugin(target.entryId),
        reopen: true,
        filter: '',
      })
      return
    }
    if (current.action === 'plugins') {
      const parsed = parsePluginPickerValue(row.value)
      if (parsed.kind === 'restart') {
        setPicker(undefined)
        try {
          const result = await controller.reconnect()
          if (result.ok) {
            const notice = pluginReconnectNotice(result.resumedSessionId)
            updatePluginsUi({ restartPending: false, showCore: false, hint: undefined })
            controller.addNotice(notice, 'dim')
            showFlash(notice, 3)
          } else {
            const errorText = sanitizePluginText(result.error ?? 'reconnect failed', 200)
            const alreadyNoticed = controller.getSnapshot().items.some(item =>
              item.kind === 'notice' && item.text.includes(errorText))
            if (!alreadyNoticed) controller.addNotice(`reconnect failed: ${errorText}`, 'err')
            showFlash(`Reconnect failed: ${errorText}`, 4)
          }
        } catch (error) {
          const errorText = sanitizePluginText(typeError(error), 200)
          controller.addNotice(`reconnect failed: ${errorText}`, 'err')
          showFlash(`Reconnect failed: ${errorText}`, 4)
        }
        return
      }
      if (parsed.kind === 'core-toggle') {
        const live = ui.get().picker
        const list = pluginsListRef.current
        if (live === undefined || live.action !== 'plugins' || list === undefined) return
        const showCore = !pluginsUiRef.current.showCore
        updatePluginsUi({ showCore, hint: undefined })
        const sort = pluginsUiRef.current.sort
        const restartPending = pluginsUiRef.current.restartPending
        const rows = pluginPickerRows(list, {
          showCore,
          restartPending,
          sort,
        })
        const subtitle = pluginsPickerSubtitle(list, { restartPending, sort })
        const selected = rows.findIndex(candidate => candidate.value === PLUGIN_PICKER_VALUES.coreToggle)
        setPicker({
          ...live,
          rows,
          subtitle,
          // Expanding/collapsing the Core group clears a search filter that would keep the
          // group's rows hidden; selection stays on the Core toggle row.
          filter: '',
          index: selected >= 0 ? selected : Math.min(live.index, Math.max(0, rows.length - 1)),
          hint: undefined,
          hintTone: undefined,
        })
        return
      }
      const list = pluginsListRef.current
      if (list === undefined) return
      const plugins = Array.isArray(list.plugins) ? list.plugins : []
      const bundles = Array.isArray(list.bundles) ? list.bundles : []
      if (parsed.kind === 'plugin') {
        const plugin = plugins.find(candidate => candidate.id === parsed.id)
          ?? plugins.find(candidate => candidate.patchId === parsed.id)
        if (plugin === undefined) {
          setPluginsPickerHint({ text: 'Plugin is no longer listed', tone: 'warn' })
          return
        }
        const displayId = pluginDisplayId(plugin)
        if (plugin.tier === 'locked') {
          setPluginsPickerHint({ text: pluginLockedHint(displayId, plugin.readOnlyReason), tone: 'dim' })
          return
        }
        if (list.writable !== true) {
          setPluginsPickerHint({ text: pluginReadOnlyHint(), tone: 'dim' })
          return
        }
        if (plugin.tier === 'confirm' && plugin.enabled) {
          const liveState = controller.getSnapshot()
          if (liveState.inFlight || liveState.status === 'running') {
            setPluginsPickerHint({ text: pluginBusyHint(), tone: 'warn' })
            return
          }
          const confirm = pluginDisableConfirm(plugin)
          setPicker({
            action: 'plugin-confirm',
            title: confirm.title,
            subtitle: confirm.subtitle,
            rows: confirm.rows,
            index: 0,
            filter: '',
            filterable: false,
            pluginTarget: {
              entryId: confirm.target.entryId,
              displayId: confirm.target.displayId,
              confirmReason: confirm.target.confirmReason,
            },
          })
          return
        }
        await runPluginToggle({
          kind: 'plugin',
          targetId: plugin.id,
          displayId,
          enabled: !plugin.enabled,
          preferredValue: row.value,
        })
        return
      }
      if (parsed.kind === 'bundle') {
        const bundle = bundles.find(candidate => candidate.name === parsed.name)
        if (bundle === undefined) {
          setPluginsPickerHint({ text: 'Bundle is no longer listed', tone: 'warn' })
          return
        }
        if (!isBundleAvailable(bundle)) {
          setPluginsPickerHint({ text: pluginNotInstalledHint(bundle.name), tone: 'dim' })
          return
        }
        if (bundle.tier === 'locked') {
          setPluginsPickerHint({ text: pluginLockedHint(bundle.name, bundle.readOnlyReason), tone: 'dim' })
          return
        }
        if (list.writable !== true) {
          setPluginsPickerHint({ text: pluginReadOnlyHint(), tone: 'dim' })
          return
        }
        await runPluginToggle({
          kind: 'bundle',
          targetId: bundle.name,
          displayId: bundle.name,
          enabled: !bundle.enabled,
          preferredValue: row.value,
        })
        return
      }
      return
    }
    if (current.action === 'permission') {
      setPicker(undefined)
      const command = `/permission ${row.value}`
      remember(command)
      const live = controller.getSnapshot()
      const setPermission = (controller as Partial<SessionController>).setPermission
      if (live.bridgeMethods.includes(BRIDGE_METHODS.sessionSetPermission) && typeof setPermission === 'function') {
        // The bridge verb switches the live session directly, so the picker works mid-turn
        // and before the first prompt; the slash command fallback stays for stock servers.
        let pending: Promise<string>
        try {
          pending = Promise.resolve(setPermission.call(controller, row.value))
        } catch (error) {
          showFlash('Permission switch failed', 3)
          controller.addNotice(`permission switch failed: ${typeError(error)}`, 'err')
          return
        }
        void pending.then(
          (preset) => { showFlash(`Permission: ${preset}`, 2) },
          (error: unknown) => {
            showFlash('Permission switch failed', 3)
            controller.addNotice(`permission switch failed: ${typeError(error)}`, 'err')
          },
        )
        return
      }
      // The controller logs the command row when it actually dispatches onto the session
      // (v0.6.5 review): logging here double-counted the row on an attached session and left
      // a phantom row behind when a connecting submit was parked by a failed startup resume.
      void controller.submit(command, false, command)
      return
    }
    if (current.action === 'preset') {
      setPicker(undefined)
      try {
        const preset = await controller.selectPreset(row.value)
        controller.addInfo([[{ text: `Agent preset: ${preset}` }]])
      } catch (error) {
        controller.addNotice(`preset change failed: ${typeError(error)}`, 'err')
      }
      return
    }
    if (current.action === 'history') {
      // Fill the prompt rather than sending it: the point of the history picker is to
      // edit an earlier prompt (or resend it unchanged with Enter). The entry is plain
      // text: live folded pastes are dropped rather than ever spliced into it, and the
      // allocator moves past any `#N` the entry itself mentions.
      setPicker(undefined)
      clearPasteStore()
      bumpPasteIdPast(row.value)
      clearImageStore()
      bumpImageIdPast(row.value)
      setDraft(row.value)
      updateHistoryIndex(null)
      setMenuDismissed(true)
      setMentionDismissed(true)
      return
    }
    if (current.action === 'rewind') {
      // Step two: the same turn, with or without putting the working tree back. A turn
      // with no checkpoint (or a directory that is not a git work tree, where none can
      // exist) offers the conversation-only choice alone rather than a file restore
      // that could only fail.
      const turnsBack = Number(row.value)
      const target = (controller.rewindTargets?.() ?? []).find(entry => entry.turnsBack === turnsBack)
      setRewindChoice({ turnsBack, text: target?.text ?? '' })
      const rows: PickerRow[] = target?.hasCheckpoint === true
        ? [
            { label: 'Rewind conversation & restore files', detail: 'the working tree goes back too', value: 'tree' },
            { label: 'Rewind conversation only', detail: 'the working tree stays as it is', value: 'conversation' },
          ]
        : [{ label: 'Rewind conversation only', detail: 'no checkpoint for this turn · the working tree stays as it is', value: 'conversation' }]
      setPicker({
        action: 'rewind-confirm', title: 'Rewind',
        subtitle: `${row.label}${row.detail === undefined ? '' : `\n${row.detail}`}`,
        rows,
        index: 0, filter: '', filterable: false,
      })
      return
    }
    if (current.action === 'rewind-confirm') {
      const choice = ui.get().rewindChoice
      setPicker(undefined)
      setRewindChoice(undefined)
      if (choice === undefined) return
      const restoreTree = row.value === 'tree'
      try {
        const info = await controller.rewindSession(choice.turnsBack, { restoreTree })
        flashRewind(info, !restoreTree)
        // The prompt the rewind retracted goes back in the input, so it can be edited
        // and re-sent straight away instead of being retyped.
        if (choice.text.length > 0) {
          // A recovered prompt is plain text: no live folded paste may splice into it.
          clearPasteStore()
          bumpPasteIdPast(choice.text)
          clearImageStore()
          bumpImageIdPast(choice.text)
          setDraft(choice.text)
          updateHistoryIndex(null)
          setMenuDismissed(true)
          setMentionDismissed(true)
        }
      } catch (error) {
        controller.addNotice(`rewind failed: ${typeError(error)}`, 'err')
      }
      return
    }
    if (current.action === 'theme') {
      setPicker(undefined)
      applyTheme(row.value as ThemePreference)
      return
    }
    if (current.action === 'config') {
      // The panel stays open: every row toggles its value live, shows the new value in its
      // detail and persists, so the next row can be changed without reopening `/config`.
      const action = configActions[row.value]
      if (action !== undefined) action()
      return
    }
    setPicker(undefined)
    if (current.action === 'model') {
      let provider = state.route.provider
      let model = row.value
      if (row.value.startsWith('typed:')) model = row.value.slice(6)
      else {
        const [p, m] = row.value.split('\u0000')
        provider = p ?? provider
        model = m ?? model
      }
      try {
        const route = await controller.setModel(provider, model)
        controller.addInfo([[{ text: `Model: ${route.model}` }]])
      } catch (error) {
        controller.addNotice(`model change failed: ${typeError(error)}`, 'err')
      }
      return
    }
    if (current.action === 'effort') {
      try {
        const route = await controller.setEffort(row.value)
        controller.addInfo([[{ text: `Reasoning effort: ${route.reasoningEffort ?? 'default'}` }]])
      } catch (error) {
        controller.addNotice(`effort change failed: ${typeError(error)}`, 'err')
      }
      return
    }
    controller.setThinking(row.value as ThinkingMode)
    persistPrefs({ thinking: row.value as ThinkingMode })
    controller.addInfo([[{ text: `Reasoning summaries: ${row.value}` }]])
  }

  /**
   * The `ProfileController` view handed to a profile's `handleCommand`: the controller's
   * own surface plus the core's picker and footer flash, so a profile can own its data
   * (e.g. a list of servers) while the core owns the chrome.
   *
   * Built once per mount and cached: a profile may key in-memory state on the controller
   * object (a `WeakMap` remembering its configured endpoint, say), so every command has to
   * receive the SAME view rather than a fresh object literal. The cached view delegates
   * through `latest` so it always sees the current controller and render closures.
   */
  const profileControllerRef = useRef<ProfileController | undefined>(undefined)
  const profileControllerLatest = useRef({ controller, showFlash })
  profileControllerLatest.current = { controller, showFlash }
  const profileController = (): ProfileController => {
    profileControllerRef.current ??= {
      get profileHost() { return profileControllerLatest.current.controller.profileHost },
      getSnapshot: () => profileControllerLatest.current.controller.getSnapshot(),
      answerApproval: (outcome, id) => profileControllerLatest.current.controller.answerApproval(outcome, id),
      addInfo: lines => profileControllerLatest.current.controller.addInfo(lines),
      openPicker: (spec) => {
        setPicker({
          action: 'profile',
          title: spec.title,
          ...(spec.subtitle === undefined ? {} : { subtitle: spec.subtitle }),
          rows: spec.rows.map(row => ({
            label: row.label,
            ...(row.detail === undefined ? {} : { detail: row.detail }),
            value: row.value,
          })),
          index: 0,
          filter: '',
          filterable: spec.filterable !== false,
          onSelect: spec.onSelect,
        })
      },
      openOverlay: (spec) => {
        profileOverlayReloadSeq.current += 1
        profileOverlayGeneration.current += 1
        profileOverlayReloading.current = null
        setProfileOverlayAutoTick(tick => tick + 1)
        beginPanelTransition(undefined)
        setDiffOverlay(undefined)
        setProfileOverlay({
          spec,
          tabIndex: profileOverlayTabIndex(spec, spec.initialTabIndex ?? 0),
          scroll: 0,
        })
      },
      submitNative: (command, raw) => {
        const latest = profileControllerLatest.current
        const live = latest.controller.getSnapshot()
        if (live.inFlight === true || live.status === 'running') {
          latest.showFlash('Still running — wait for the turn to finish', 2)
          return
        }
        return latest.controller.submit(command, false, raw)
      },
      flash: (text, seconds) => profileControllerLatest.current.showFlash(text, seconds),
    }
    return profileControllerRef.current
  }

  /**
   * Reload one profile overlay spec in place, guarding a closed/replaced overlay and
   * clamping the retained scroll offset to the refreshed tab's content.
   */
  const reloadProfileOverlay = async (overlay: ProfileOverlayState): Promise<boolean> => {
    const spec = overlay.spec
    if (spec.reload === undefined) return false
    if (profileOverlayReloading.current !== null) return false
    const token = ++profileOverlayReloadSeq.current
    profileOverlayReloading.current = token
    const generation = profileOverlayGeneration.current
    const sessionId = controller.getSnapshot().sessionId
    let nextSpec: ProfileOverlaySpec | undefined
    try {
      nextSpec = await spec.reload()
    } catch {
      return false
    } finally {
      if (profileOverlayReloading.current === token) profileOverlayReloading.current = null
    }
    if (nextSpec === undefined || token !== profileOverlayReloadSeq.current) return false
    if (generation !== profileOverlayGeneration.current) return false
    if (controller.getSnapshot().sessionId !== sessionId) return false
    const current = profileOverlayRef.current
    if (current === undefined || current.spec !== spec) return false
    const currentTabId = current.spec.tabs[current.tabIndex]?.id ?? current.spec.tabs[0]?.id
    const found = currentTabId === undefined
      ? -1
      : nextSpec.tabs.findIndex(tab => tab.id === currentTabId)
    const tabIndex = found >= 0
      ? found
      : profileOverlayTabIndex(nextSpec, Math.min(current.tabIndex, Math.max(0, nextSpec.tabs.length - 1)))
    const lines = profileOverlayTabLines(nextSpec, tabIndex, width)
    const scroll = clampOverlayScroll(current.scroll, lines.length, overlayViewport)
    setProfileOverlay({ spec: nextSpec, tabIndex, scroll })
    return true
  }

  const profileOverlayAutoRefresh = clampProfileOverlayAutoRefreshMs(profileOverlay?.spec.autoRefreshMs)
  const profileOverlayHasReload = profileOverlay?.spec.reload !== undefined
  useEffect(() => {
    if (profileOverlay === undefined || profileOverlayAutoRefresh === undefined || !profileOverlayHasReload) return
    if (state.pendingApproval !== undefined || state.pendingQuestion !== undefined) return
    const generation = profileOverlayGeneration.current
    const sessionId = controller.getSnapshot().sessionId
    let cancelled = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const alive = (): boolean => !cancelled
      && profileOverlayRef.current !== undefined
      && profileOverlayGeneration.current === generation
      && controller.getSnapshot().sessionId === sessionId
    timer = setTimeout(() => {
      timer = undefined
      void (async () => {
        if (!alive()) return
        const live = controller.getSnapshot()
        if (live.pendingApproval !== undefined || live.pendingQuestion !== undefined) return
        const current = profileOverlayRef.current
        if (current === undefined || current.spec.reload === undefined) return
        if (clampProfileOverlayAutoRefreshMs(current.spec.autoRefreshMs) === undefined) return
        await reloadProfileOverlay(current)
        if (!alive()) return
        const after = profileOverlayRef.current
        if (after === undefined || after.spec.reload === undefined) return
        if (clampProfileOverlayAutoRefreshMs(after.spec.autoRefreshMs) === undefined) return
        const liveAfter = controller.getSnapshot()
        if (liveAfter.pendingApproval !== undefined || liveAfter.pendingQuestion !== undefined) return
        setProfileOverlayAutoTick(tick => tick + 1)
      })()
    }, profileOverlayAutoRefresh)
    return () => {
      cancelled = true
      if (timer !== undefined) clearTimeout(timer)
    }
  }, [
    profileOverlay !== undefined, profileOverlayAutoRefresh, profileOverlayHasReload, profileOverlayAutoTick,
    state.pendingApproval !== undefined, state.pendingQuestion !== undefined, state.sessionId,
    width, overlayViewport,
  ])

  /**
   * `/diff`: read the working tree and open (or refresh) the overlay for `tab`.
   *
   * A non-repository, a failed read, or a clean tree never opens an overlay: it is reported
   * in the transcript (and flashed when it is good news) instead. Refreshing keeps the
   * current scroll offset, clamped to the new content, so `r` does not jump the view.
   */
  const openDiffOverlay = async (tab: DiffTab, keepScroll = false): Promise<void> => {
    const res = await loadGitDiff(state.cwd)
    if (!res.ok) {
      controller.addNotice(
        res.notRepo === true ? 'Not a git repository' : `diff failed: ${res.error}`,
        res.notRepo === true ? 'dim' : 'err',
      )
      if (keepScroll) {
        beginPanelTransition(undefined)
        setDiffOverlay(undefined)
      }
      return
    }
    if (res.files.length === 0 && res.untrackedFiles.length === 0 && res.stagedDiff.length === 0 && res.unstagedDiff.length === 0) {
      showFlash(`Working tree clean (${res.branch})`, 3)
      controller.addNotice(`Working tree clean (${res.branch})`, 'dim')
      if (keepScroll) {
        beginPanelTransition(undefined)
        setDiffOverlay(undefined)
      }
      return
    }
    // The overlay owns the frame from here on: a press armed on the view underneath it ends
    // in this tick, and bottom-row hit-testing stays off until the overlay's own frame paints
    // (Round-4 T03, T04).
    beginPanelTransition(undefined)
    setDiffOverlay(current => {
      // A refresh that lands after the overlay was closed must not reopen it.
      if (keepScroll && current === undefined) return current
      // A fresh open starts unified; a refresh keeps the current layout and clamps the
      // scroll offset to the new content's end.
      const layout: DiffLayout = keepScroll ? (current?.layout ?? 'unified') : 'unified'
      const maxScroll = Math.max(0, buildDiffOverlayLines(res, tab, width, layout).length - overlayViewport)
      return {
        data: res,
        tab,
        layout,
        scroll: keepScroll ? Math.min(current?.scroll ?? 0, maxScroll) : 0,
      }
    })
  }

  const runLocalCommand = async (name: string, raw: string, args: string): Promise<void> => {
    if (name === '/quit') { if (raw.length > 0) controller.addCommand(raw); quit(); return }
    if (name === '/new') { controller.addCommand(raw); await controller.newSession(); return }
    controller.addCommand(raw)
    // Profile-owned commands (e.g. Flare's `/btw`) are dispatched by the active profile
    // rather than the core switch: the core has no idea they exist.
    if (profile?.handleCommand !== undefined && await profile.handleCommand(name, raw, args, profileController())) return
    switch (name) {
      case '/help': controller.addInfo(helpCommandLines(width, nativeCommands, menuCommands, capabilities, shortcuts)); break
      case '/status': controller.addInfo(statusInfoLines(controller.statusRows())); break
      case '/context': {
        // Prefer the bridge's loaded-context report when advertised; fall back to the
        // live session telemetry on a stock SDK server or an older bridge.
        const liveState = controller.getSnapshot()
        let report: SessionContextReport | undefined
        if (liveState.bridgeMethods.includes(BRIDGE_METHODS.sessionContext)) {
          const host = controller.profileHost
          if (typeof host?.request === 'function') {
            try {
              const raw = await host.request(BRIDGE_METHODS.sessionContext, { sessionId: liveState.sessionId })
              if (raw !== null && typeof raw === 'object') report = raw as SessionContextReport
            } catch {
              report = undefined
            }
          }
        }
        const current = controller.getSnapshot()
        // A session switch during the request must not paint the old session's breakdown.
        if (current.sessionId !== liveState.sessionId) break
        controller.addInfo(statusInfoLines(contextRows(report, current)))
        break
      }
      case '/rename': {
        const live = controller.getSnapshot()
        const requested = args.trim()
        if (requested.length === 0) {
          const currentTitle = live.title.trim()
          controller.addInfo([
            [{ text: `Current session title: ${currentTitle.length > 0 ? currentTitle : '(none)'}`, ...(currentTitle.length === 0 ? { dim: true } : {}) }],
            [{ text: 'Usage: /rename <new title>', dim: true }],
          ])
          break
        }
        if (!live.bridgeMethods.includes(BRIDGE_METHODS.sessionRename)) {
          controller.addNotice('rename needs the session/rename capability in this profile', 'warn')
          break
        }
        try {
          const result = await controller.renameSession(requested)
          // A session switch while the request was in flight must not rename the new session.
          if (controller.getSnapshot().sessionId !== live.sessionId) break
          controller.addNotice(`Renamed session to "${result.title}"`, 'dim')
        } catch (error) {
          if (controller.getSnapshot().sessionId !== live.sessionId) break
          controller.addNotice(`rename failed: ${typeError(error)}`, 'err')
        }
        break
      }
      case '/export': {
        // Read the live session, not the painted frame: while connecting the provisional
        // session still names the launch directory and a UUID the startup resume replaces
        // (v0.6.5 N12). A run that raced the connection writes nothing at all.
        const liveState = controller.getSnapshot()
        if (liveState.connecting === true) break
        // A transcript can quote tool output that carries an env secret: redact the finished
        // Markdown with the controller's own env-secret pass before anything touches disk.
        const redact = (text: string): string =>
          typeof controller.redactText === 'function' ? controller.redactText(text) : text
        const markdown = exportSessionMarkdown(liveState, { profile, redact })
        // No path: the writer lands the file in the state directory's `exports/` folder, not
        // in `cwd`; an explicit path still resolves against `cwd` (and `~/` against HOME).
        const requested = args.trim()
        try {
          const result = writeExport(
            markdown,
            requested.length === 0 ? undefined : requested,
            liveState.cwd,
            defaultExportFilename(liveState),
          )
          if (!result.ok) {
            controller.addNotice(`export failed: ${result.error}`, 'err')
            break
          }
          showFlash(`Exported to ${result.path}`, 3)
          controller.addNotice(`Exported to ${result.path} · ${result.bytes.toLocaleString()} bytes`, 'dim')
        } catch (error) {
          controller.addNotice(`export failed: ${typeError(error)}`, 'err')
        }
        break
      }
      case '/diag': {
        controller.addInfo(statusInfoLines(controller.diagnosticsRows()))
        const stderr = controller.stderrTail(20)
        if (stderr.length > 0) controller.addInfo(stderr.map(line => [{ text: `  ${line}`, dim: true }]))
        break
      }
      case '/doctor': {
        const liveState = controller.getSnapshot()
        const sessionId = liveState.sessionId
        const dshHome = typeof controller.dshHome === 'function' ? controller.dshHome() : undefined
        const captured: { report?: DoctorReport } = {}
        try {
          const code = await runDoctor({
            write: () => {},
            onReport: value => { captured.report = value },
            cwd: liveState.cwd,
            dshProfile: liveState.dshProfile,
            ...(dshHome === undefined ? {} : { dshHome }),
          })
          // A session switch while the offline checks ran must not paint the old one.
          if (controller.getSnapshot().sessionId !== sessionId) break
          if (captured.report !== undefined) controller.addInfo(doctorCardLines(captured.report))
          else controller.addNotice(code === 0 ? 'doctor: ok' : 'doctor: failed', code === 0 ? 'dim' : 'err')
        } catch (error) {
          if (controller.getSnapshot().sessionId !== sessionId) break
          controller.addNotice(`doctor failed: ${typeError(error)}`, 'err')
        }
        break
      }
      case '/copy': copyArgs(args); break
      case '/mouse': {
        // Inline mode never enters the alternate screen (and so never enables terminal mouse
        // reporting); turning it on here would swallow the terminal's own selection without
        // an alternate screen to restore, so the toggle is fullscreen-only.
        if (!fullscreen) {
          controller.addNotice('Mouse capture is only available in fullscreen mode', 'dim')
          break
        }
        const next = !ui.get().prefs.mouse
        applyMouseCapture(next)
        showFlash(next
          ? 'Mouse on: the wheel scrolls the conversation and a drag copies (Option-drag selects as the terminal does). /mouse turns it off.'
          : 'Mouse off: select and copy as the terminal does; PgUp and PgDn scroll. /mouse turns it on.')
        break
      }
      case '/theme': {
        // Surrounding quotes are stripped so `/theme "Catppuccin Mocha"` resolves like
        // `/theme catppuccin-mocha`; `findTheme` then matches by id, display name or alias,
        // case- and separator-insensitively (`terminal` is the `ansi` palette).
        const arg = args.trim().replace(/^["']|["']$/g, '').trim()
        if (arg.length === 0) { openThemePicker(); break }
        if (arg.toLowerCase() === 'auto') { applyTheme('auto'); break }
        const match = findTheme(arg, registry)
        if (match === undefined) {
          controller.addNotice(`Unknown theme: ${arg} · run /theme to pick one from the list`, 'dim')
          break
        }
        applyTheme(match.id)
        break
      }
      case '/config': openConfigPicker(); break
      case '/plugins': await openPluginsPicker(); break
      case '/timestamps': {
        const arg = args.trim().toLowerCase()
        if (arg.length > 0 && arg !== 'on' && arg !== 'off') {
          controller.addNotice('Usage: /timestamps [on|off]', 'dim')
          break
        }
        const next = arg === 'on' ? true : arg === 'off' ? false : !ui.get().prefs.timestamps
        persistPrefs({ timestamps: next })
        showFlash(`Timestamps: ${next ? 'on' : 'off'}`, 2)
        break
      }
      case '/resume': await openSessionsPicker('Resume a session'); break
      case '/sessions': await openSessionsPicker('Sessions'); break
      case '/delete': {
        const live = controller.getSnapshot()
        if (!live.bridgeMethods.includes(BRIDGE_METHODS.sessionDelete)) {
          controller.addNotice('delete needs the session/delete capability in this profile', 'warn')
          break
        }
        const requested = args.trim()
        if (requested.length === 0) {
          await openSessionsPicker('Delete a session', { sessionAction: 'delete' })
          break
        }
        try {
          let sessions: SessionSummary[] | undefined
          let listError: unknown
          try {
            sessions = await controller.listSessions({ limit: RESUME_SCAN_LIMIT })
          } catch (error) {
            listError = error
          }
          const sessionId = await lookupResumeSessionId(requested, async () => {
            if (sessions === undefined) throw listError ?? new Error('session list failed')
            return { sessions }
          })
          if (sessionId === controller.getSnapshot().sessionId) {
            controller.addNotice('Cannot delete the active session', 'warn')
            break
          }
          const title = sessions?.find(session => session.sessionId === sessionId)?.title
          openDeleteConfirm({ sessionId, ...(title === undefined ? {} : { title }) })
        } catch (error) {
          controller.addNotice(`delete failed: ${typeError(error)}`, 'err')
        }
        break
      }
      case '/fork': {
        try {
          const info = await controller.forkSession(args)
          // Always name the child id: the fork inherits the parent's transcript and
          // usually its title, so `Forked to <title>` alone reads like `Resumed …`.
          // A title is mentioned only when the fork itself set one (`/fork <name>`).
          const id = shortSessionId(info.sessionId)
          showFlash(info.forkTitle === undefined ? `Forked to ${id}` : `Forked to ${id} · ${info.forkTitle}`, 3)
        } catch (error) {
          controller.addNotice(`fork failed: ${typeError(error)}`, 'err')
        }
        break
      }
      case '/rewind': {
        const count = args.length === 0 ? 1 : Number(args)
        if (!Number.isInteger(count) || count < 0) {
          controller.addNotice('rewind needs a number of turns (/rewind [n])', 'err')
          break
        }
        try {
          // The child id first, like `/fork`: the replayed log and the inherited title
          // are identical to what was there before the rewind. `/rewind 0` keeps the
          // session and only puts the working tree back.
          flashRewind(await controller.rewindSession(count))
        } catch (error) {
          controller.addNotice(`rewind failed: ${typeError(error)}`, 'err')
        }
        break
      }
      case '/preset': await openPresetPicker(); break
      case '/cwd': {
        if (args.length === 0) {
          controller.addInfo([[{ text: `Working directory: ${state.cwd}` }]])
          break
        }
        try {
          const cwd = await controller.setWorkingDirectory(args)
          controller.addInfo([[{ text: `Working directory: ${cwd}` }]])
        } catch (error) {
          controller.addNotice(`cwd failed: ${typeError(error)}`, 'err')
        }
        break
      }
      case '/diff': {
        const arg = args.trim().toLowerCase()
        if (arg.length > 0 && arg !== 'all' && arg !== 'unstaged' && arg !== 'staged') {
          controller.addNotice('Usage: /diff [all|unstaged|staged]', 'dim')
          break
        }
        const tab: DiffTab = arg === 'unstaged' ? 'unstaged' : arg === 'staged' ? 'staged' : 'all'
        await openDiffOverlay(tab)
        break
      }
      case '/thinking': openThinkingPicker(); break
      case '/model': await openModelPicker(); break
      case '/effort': await openEffortPicker(); break
      default: controller.addInfo([[{ text: `${name}: not available here`, dim: true }]])
    }
  }

  /**
   * Run `!<command>` locally: append a live `shell` card, stream its output into it, and
   * settle it with the exit status. Nothing here touches the DSH session or the LLM —
   * the command runs in the session's working directory through the host shell.
   */
  const startLocalShell = (command: string): void => {
    const cwd = state.cwd
    const id = controller.appendShell(command)
    const abort = new AbortController()
    runningShells.current.set(id, abort)
    const startedAt = Date.now()
    const settle = (result: LocalShellResult): void => {
      runningShells.current.delete(id)
      // The command is over: `/rewind` may restore the tree again (Round-3 R06).
      controller.releaseShell(id)
      const status = result.cancelled ? 'cancelled' : (result.exitCode === 0 && result.error === undefined ? 'done' : 'error')
      controller.updateShell(id, {
        status,
        output: result.output,
        exitCode: result.exitCode,
        signal: result.signal,
        truncated: result.truncated,
        durationMs: result.durationMs,
        ...(result.error === undefined ? {} : { error: result.error }),
      })
    }
    // The card is on screen at once, but the command itself waits for the predecessor
    // turn's checkpoint capture: a `!<command>` that wrote to the working tree while a
    // capture was still snapshotting would be recorded as that turn's checkpoint (review
    // S06, re-audit M03). The wait also re-checks the session, an Esc that aborted the card
    // while it waited, and shutdown — and a session switch or `/rewind` invalidates the
    // admission outright (Round-3 R06), while a run that has started is registered with the
    // controller so a `/rewind` refuses to restore the tree under it.
    void (async () => {
      const admitted = await controller.awaitShellAdmission(id)
      if (!admitted || abort.signal.aborted) {
        // Nothing ran: settle the card as cancelled rather than leaving it "running".
        if (runningShells.current.get(id) === abort) runningShells.current.delete(id)
        controller.releaseShell(id)
        controller.updateShell(id, {
          status: 'cancelled', output: '', exitCode: null, signal: null, durationMs: Date.now() - startedAt,
        })
        return
      }
      await runShell(command, {
        cwd,
        signal: abort.signal,
        onChunk: (output, truncated) => {
          // A chunk that lands after the card settled (or after the app left) is ignored.
          if (!runningShells.current.has(id)) return
          controller.updateShell(id, { output, ...(truncated ? { truncated: true } : {}) })
        },
      })
        .catch((error: unknown): LocalShellResult => ({
          output: '',
          exitCode: null,
          signal: null,
          cancelled: abort.signal.aborted,
          truncated: false,
          durationMs: Math.max(0, Date.now() - startedAt),
          error: typeError(error),
        }))
        .then(settle)
    })()
  }

  /** Esc/Ctrl+C draft clear: remember it in history, as an undo point and keep its pastes. */
  const clearDraftWithUndo = (): void => {
    const before = draftSnapshot()
    if (before.value.length > 0 || imageStore.current.size > 0) {
      undoStack.current.record(before)
      // History keeps what the draft really said: a folded paste expands before it is
      // saved, and the cleared draft takes its folded pastes with it.
      const remembered = expandPastePills(stripImagePills(before.value, imageStore.current), pasteStore.current).trim()
      if (remembered.length > 0) remember(remembered)
    }
    clearPasteStore()
    clearImageStore()
    setDraft('', 0)
    nextImageId.current = 1
    prunePasteStore('')
    showFlash('Cleared · ↑ brings it back', 2)
  }

  const submitText = (text: string): void => {
    // A folded paste submits its verbatim text: the pill is only what the prompt shows.
    // Expanding first means `/`, `!`, history and the model all see the real text.
    const expanded = expandPastePills(text, pasteStore.current)
    // Attached image pills become inline content blocks; the tokens themselves never leak
    // into the prompt text. An image-only draft still submits.
    const attachedImages = promptImagesInDraft(expanded, imageStore.current)
    const trimmed = stripImagePills(expanded, imageStore.current).trim()
    const hasImages = attachedImages.length > 0
    if (trimmed.length === 0 && !hasImages) return
    // A leading slash command, resolved once: `/quit` (and its `/exit` alias) is always
    // honoured below, even while a session switch is in flight — a switch that hangs must
    // never trap the user in the UI.
    const parsed = parseSlash(trimmed)
    const command = parsed === undefined ? undefined : resolveCommand(parsed.name, extraCommands)
    // The state as of this key, not the last painted frame (v0.6.5 N13): a chunk carrying
    // Enter, a paste and a second Enter submits the first prompt synchronously (setting
    // `inFlight`), so the second Enter must see that turn running and steer instead of
    // calling `submit`, which refuses with `still running` after the draft was cleared.
    const liveState = controller.getSnapshot()
    const liveSwitching = liveState.switching === true
    const liveConnecting = liveState.connecting === true
    // Connecting has no turn to steer: a prompt sent then is queued for the connection.
    const liveBusy = !liveConnecting && (liveState.inFlight === true || liveState.status === 'running')
    if (liveSwitching && command?.name !== '/quit') {
      // A session switch is still in flight: a turn sent now would land on a session that
      // is being closed, forked or rewinded. Keep what the user typed so it can go out
      // once the switch is over — and keep the folded pastes it still names.
      showFlash('Switching session…', 2)
      return
    }
    if (liveConnecting && trimmed.startsWith('!')) {
      // A local shell runs at once in `state.cwd`, which while connecting is still the launch
      // directory — the startup `--resume`/`-c` has not selected the session (and its cwd)
      // yet (v0.6.4 M03). Keep the draft and its folded pastes so Enter runs it once the
      // connection settles, the same way a session switch preserves the composer.
      showFlash('Connecting… local shell available once connected', 2)
      return
    }
    if (liveConnecting && command?.name === '/export') {
      // `/export` is session-specific: while connecting the provisional session still carries
      // the launch cwd and a UUID the resume is about to replace, so exporting now would write
      // the transcript into the wrong directory under the wrong id (v0.6.5 N12). Keep the
      // draft and its folded pastes so Enter exports the settled session once connected.
      showFlash('Connecting… /export available once connected', 2)
      return
    }
    // The canonical name a native slash command dispatches under: an alias resolves to the
    // command it stands for, so a profile that hides `/compact` hides its alias too and
    // `/compact`'s argument rule still applies to what the user actually typed.
    const canonical = parsed === undefined ? undefined : (resolveCommand(parsed.name)?.name ?? parsed.name)
    // A native slash command goes out through `controller.submit`, which refuses while a turn
    // is running (`still running`). Gate it here — BEFORE the composer is cleared and before
    // anything is logged — so a coalesced `Enter` + `/permission …` + `Enter` keeps the
    // command (and its folded pastes) in the draft instead of wiping it (v0.6.5 review).
    // `/permission` with no arguments only opens the local picker, so the busy turn does not
    // gate it.
    const nativeSubmit = parsed !== undefined && isNativeCommand(parsed.name)
      && !(canonical === '/permission' && parsed.args.length === 0)
    if (liveBusy && nativeSubmit) {
      showFlash('Still running — wait for the turn to finish', 2)
      return
    }
    // The submission goes through: the draft and its undo history are done, any pills it
    // expanded are dropped, and a stashed draft returns to the now-empty composer so the
    // user can keep writing it immediately.
    draftPills.current = undefined
    draftImages.current = undefined
    clearHint()
    undoStack.current.clear()
    const restoredDraft = restoreStashedAfterSubmit(stashedDraft.current, { value: '', cursor: 0 })
    stashedDraft.current = restoredDraft.stash
    applyDraftSnapshot(restoredDraft.draft)
    nextImageId.current = 1
    bumpImageIdPast(restoredDraft.draft.value)
    prunePasteStore(restoredDraft.draft.value)
    pruneImageStore(restoredDraft.draft.value)
    setMenuDismissed(false)
    setMentionDismissed(false)
    updateHistoryIndex(null)
    setAnchor(null)
    lastEsc.current = undefined
    if (trimmed.startsWith('/')) {
      if (parsed !== undefined) {
        if (command !== undefined && command.kind === 'local') {
          void runLocalCommand(command.name, trimmed, parsed.args)
          return
        }
        if (isNativeCommand(parsed.name)) {
          // The profile row and the per-command rules are keyed by the canonical name (see
          // above). The notice names the spelling the user typed.
          const canonicalName = canonical ?? parsed.name
          if (nativeCommands !== undefined && !nativeCommands.has(canonicalName)) {
            controller.addNotice(`${parsed.name} is not available in this profile`, 'warn')
            return
          }
          if (canonicalName === '/compact' && parsed.args.length > 0) {
            controller.addNotice('Usage: /compact (no arguments)', 'dim')
            return
          }
          remember(trimmed)
          if (canonicalName === '/permission' && parsed.args.length === 0) {
            void openPermissionPicker()
            return
          }
          // dsh resolves its builtin command tokens by their canonical lowercase name, so
          // the canonical slash is what reaches the backend: a mixed-case `/Permission …`
          // or a CJK `/权限 …` executes as the command it names instead of leaking through
          // as a hidden user prompt. The typed text rides along as the display text: the
          // controller logs the command row only when it actually dispatches onto an attached
          // session, so a queued connecting command leaves no phantom row if the startup
          // resume fails and logs on the resumed session when it succeeds (v0.6.5 review).
          const submission = `/${canonicalName.slice(1)}${parsed.args.length > 0 ? ` ${parsed.args}` : ''}`
          void controller.submit(submission, false, trimmed)
          return
        }
      }
    }
    // `!<command>` is a local shell passthrough: it runs here and never reaches the model —
    // neither submitted nor steered, whether a turn is running or not.
    if (trimmed.startsWith('!')) {
      const cmd = trimmed.slice(1).trim()
      if (cmd.length === 0) {
        controller.addNotice('Usage: !<shell command>', 'dim')
        return
      }
      remember(trimmed)
      startLocalShell(cmd)
      return
    }
    if (trimmed.length > 0) remember(trimmed)
    if (liveBusy) void controller.steer(trimmed, hasImages ? attachedImages : undefined)
    else void controller.submit(trimmed, true, undefined, hasImages ? attachedImages : undefined)
  }

  /** The currently owning modal, inspected synchronously and fail-closed. */
  const uiControlModalKind = (): UiControlModalKind | undefined => {
    const liveState = controller.getSnapshot()
    if (liveState.pendingApproval !== undefined) return 'approval'
    if (liveState.pendingQuestion !== undefined) return 'question'
    if (diffOverlayRef.current !== undefined) return 'diff'
    if (profileOverlayRef.current !== undefined) return 'overlay'
    const liveUi = ui.get()
    if (liveUi.picker !== undefined || liveUi.pendingPickerToken !== null || activePickerRef.current) return 'picker'
    if (helpOpenRef.current) return 'help'
    if (liveUi.search.open) return 'search'
    return undefined
  }

  /**
   * Stage inserted text through the smart-paste filter: blocks past the fold threshold
   * become a fresh `[Pasted #N · M lines]` pill backed by `pasteStore`, anything shorter
   * stays inline. Shared by bracketed paste and external `dsh-tui/ui-control` inserts so
   * both use one threshold, allocator and store.
   */
  const stagePastedText = (
    pasted: string,
  ): { text: string; folded: boolean; lines: number; idExhausted: boolean } => {
    const lines = countPasteLines(pasted)
    if (!shouldFoldPaste(pasted)) return { text: pasted, folded: false, lines, idExhausted: false }
    // Never hand out an id whose token the draft already contains as typed text (the pill
    // would be born indistinguishable from the literal copy sitting beside it) nor one the
    // store already tracks (that would overwrite a live paste). The search is bounded and
    // every candidate is a safe, bounded id — an absurd id in a history-derived draft can
    // therefore never spin the allocator.
    const picked = allocatePasteId(nextPasteId.current, id =>
      pasteStore.current.has(id) || ui.get().input.includes(formatPastePill(id, lines)))
    if (picked === undefined) return { text: pasted, folded: false, lines, idExhausted: true }
    nextPasteId.current = picked.next
    pasteStore.current.set(picked.id, pasted)
    return { text: formatPastePill(picked.id, lines), folded: true, lines, idExhausted: false }
  }

  /**
   * `dsh-tui/ui-control` reverse-RPC handler (generic external client seam).
   *
   * Reads the controller snapshot, synchronous UI store and modal refs per call so a
   * handler registered once on mount can never act on a stale rendered closure.
   */
  const handleUiControlRequest: UiControlHandler = (incoming): UiControlResponse => {
    const parsed = parseUiControlRequest(incoming)
    if (!parsed.ok) return parsed.error
    const request = parsed.request
    if (request.action === 'status') {
      const liveState = controller.getSnapshot()
      const busy = liveState.inFlight === true || liveState.status === 'running'
      const modalKind = uiControlModalKind()
      const status: UiControlStatusResponse = {
        ok: true,
        state: modalKind !== undefined
          ? 'modal-open'
          : liveState.connecting === true
            ? 'connecting'
            : liveState.switching === true
              ? 'switching'
              : busy ? 'busy' : 'idle',
        ...(modalKind === undefined ? {} : { modalKind }),
        busy,
        sessionId: liveState.sessionId,
        ...(liveState.title.length > 0 ? { title: liveState.title } : {}),
        cwd: liveState.cwd,
        profile: profileName,
        draftLength: ui.get().input.length,
      }
      return status
    }
    const text = request.text
    const insert: UiControlInsertRequest = request
    const modalKind = uiControlModalKind()
    if (modalKind !== undefined) return { ok: false, reason: 'ui-blocked', modalKind }
    const liveState = controller.getSnapshot()
    if (liveState.connecting === true) return { ok: false, reason: 'connecting' }
    if (liveState.switching === true) return { ok: false, reason: 'switching' }
    const busy = liveState.inFlight === true || liveState.status === 'running'
    const mode = insert.mode ?? 'insert'
    if (busy && insert.submit === true && insert.queue === true) {
      const enqueue = (controller as Partial<SessionController>).enqueuePrompt
      if (typeof enqueue !== 'function') {
        return { ok: false, reason: 'ui-not-ready', detail: 'prompt queue unavailable' }
      }
      const queued = enqueue.call(controller, text)
      if (!queued) return { ok: false, reason: 'ui-not-ready', detail: 'prompt queue refused the insert' }
      showFlash('Queued from external client', 3)
      return {
        ok: true, applied: 'queued', submitted: false, queued: true, folded: false,
        draftLength: ui.get().input.length,
      }
    }
    const draft = ui.get().input
    if (mode === 'replace' && draft.length > 0 && insert.force !== true) {
      return { ok: false, reason: 'draft-non-empty', detail: 'composer already contains draft text' }
    }
    // Record the pre-insert snapshot BEFORE staging the paste pill and mutating the draft:
    // Ctrl+Z must restore the prior draft (and its live pills) exactly as it was.
    undoStack.current.record(draftSnapshot())
    draftPills.current = undefined
    draftImages.current = undefined
    clearHint()
    updateHistoryIndex(null)
    setMenuDismissed(false)
    setMentionDismissed(false)
    lastEsc.current = undefined
    const staged = stagePastedText(text)
    // Reuse the composer edit path (reconciliation + undo/prune ordering + synchronous draft
    // write) so existing `[Pasted #N]` / `[Image #N]` pills stay live alongside a new pill.
    const nextDraft = edit((value, position) => {
      if (mode === 'replace') return { value: staged.text, position: staged.text.length }
      if (mode === 'append') {
        const next = value.length === 0 ? staged.text : `${value}\n${staged.text}`
        return { value: next, position: next.length }
      }
      return insertText(value, position, staged.text)
    }, 'none')
    prunePasteStore(nextDraft)
    pruneImageStore(nextDraft)
    const applied = mode === 'append' ? 'appended' : mode === 'replace' ? 'replaced' : 'inserted'
    if (insert.submit === true) {
      if (!busy) {
        submitText(nextDraft)
        showFlash('Submitted from external client', 3)
        return {
          ok: true, applied: 'submitted', submitted: true, queued: false, folded: staged.folded,
          draftLength: ui.get().input.length,
        }
      }
      showFlash('Inserted into composer (busy)', 3)
      return {
        ok: true, applied, submitted: false, queued: false,
        reason: 'busy', folded: staged.folded, draftLength: ui.get().input.length,
      }
    }
    showFlash('Inserted from external client', 2)
    return {
      ok: true, applied, submitted: false, queued: false, folded: staged.folded,
      draftLength: ui.get().input.length,
    }
  }

  const uiControlHandlerRef = useRef<UiControlHandler | undefined>(undefined)
  uiControlHandlerRef.current = handleUiControlRequest
  useEffect(() => {
    const register = (controller as Partial<SessionController>).setUiControlHandler
    if (typeof register !== 'function') return
    const dispose = register.call(controller, (request) => {
      const handler = uiControlHandlerRef.current
      return handler === undefined ? { ok: false, reason: 'ui-not-ready' } : handler(request)
    })
    return () => { if (typeof dispose === 'function') dispose() }
  }, [controller])

  /**
   * Apply one composer edit (typing, paste, delete) and return the draft that results, so a
   * caller that must hand the very same text on — Ctrl+G combined with typeahead in one
   * chunk opens the editor on the text it just inserted — never reads a stale render value.
   */
  const edit = (
    transform: (value: string, position: number) => { value: string; position: number },
    undoMode: 'bulk' | 'typing' | 'none' = 'bulk',
    insertedText?: string,
  ): string => {
    clearHint()
    // The live draft, not the render's: two callbacks can land in one stdin chunk (paste
    // then Enter, two pastes), and the second must transform the first one's result.
    const base = ui.get().input
    const caretAt = ui.get().cursor
    const baseImages = imageStore.current.size > 0 ? new Map(imageStore.current) : undefined
    const result = transform(base, caretAt)
    const afterImages = imageStore.current.size > 0 ? new Map(imageStore.current) : undefined
    // Typing (or pasting) the exact text of an issued pill token is literal text, not a
    // second pill: re-key the genuine pill so it keeps its stored paste and the copy stays
    // ordinary characters (never expanded, never deleted atomically). The pre-edit cursor
    // anchors the mapping, so pasting a literal token in front of the real pill (even
    // directly at offset 0 with no separator) still re-keys the real pill, not the copy.
    // The allocator never leaves the valid id range, so a re-keyed pill always gets a safe,
    // incrementing id even after an absurd `#N` in a history-derived draft.
    const reconciled = reconcilePastePills(base, result.value, pasteStore.current, () => {
      const id = isPasteId(nextPasteId.current) ? nextPasteId.current : 1
      nextPasteId.current = nextPasteIdAfter(id)
      return id
    }, caretAt)
    let position = result.position
    for (const rekey of reconciled.rekeys) {
      const growth = (rekey.end - rekey.start) - (rekey.oldEnd - rekey.oldStart)
      if (position >= rekey.oldEnd) position += growth
      else if (position > rekey.oldStart) position = Math.min(rekey.start + (position - rekey.oldStart), rekey.end)
    }
    if (undoMode !== 'none' && (reconciled.value !== base || position !== caretAt || !sameImageMap(baseImages, afterImages))) {
      const before: DraftSnapshot = {
        value: base,
        cursor: caretAt,
        ...(baseImages === undefined ? {} : { images: baseImages }),
      }
      const after: DraftSnapshot = {
        value: reconciled.value,
        cursor: position,
        ...(afterImages === undefined ? {} : { images: afterImages }),
      }
      const simpleInsert = insertedText !== undefined
        && result.value === base.slice(0, caretAt) + insertedText + base.slice(caretAt)
        && reconciled.value === result.value
        && position === result.position
        && sameImageMap(baseImages, afterImages)
      if (undoMode === 'typing' && simpleInsert && insertedText !== undefined) {
        undoStack.current.recordInsert(before, after, insertedText)
      } else {
        undoStack.current.record(before)
      }
    }
    // A pill the edit removed (or rewrote) leaves its verbatim text behind: drop what the
    // draft, undo history and stashed draft no longer name.
    prunePasteStore(reconciled.value)
    pruneImageStore(reconciled.value)
    // Editing abandons any history browsing: a stashed draft's pastes are gone for good.
    draftPills.current = undefined
    draftImages.current = undefined
    setDraft(reconciled.value, position)
    setMenuDismissed(false)
    setMentionDismissed(false)
    updateHistoryIndex(null)
    // Typing between two Esc presses means the second one is not a double-Esc rewind.
    lastEsc.current = undefined
    return reconciled.value
  }

  /**
   * Attach one validated image as an atomic `[Image #N]` pill at the cursor (or replacing
   * an `@query` range), enforcing the per-turn cap and recording one undo point.
   */
  const attachImage = (
    image: InlineImage,
    options: { replaceRange?: { start: number; end: number }; flash?: boolean } = {},
  ): number | undefined => {
    const currentDraft = ui.get().input
    const attached = attachedImagesInDraft(currentDraft, imageStore.current)
    if (attached.length >= MAX_ATTACHED_IMAGES) {
      showFlash(`Image limit reached (max ${MAX_ATTACHED_IMAGES} per turn)`, 3)
      return undefined
    }
    const taken = (id: number): boolean => {
      if (imageStore.current.has(id)) return true
      const token = formatImagePill(id)
      if (currentDraft.includes(token)) return true
      if (stashedDraft.current?.value.includes(token) === true) return true
      if (stashedDraft.current?.images?.has(id) === true) return true
      if (undoStack.current.referencedValues().some(value => value.includes(token))) return true
      return false
    }
    const picked = allocatePasteId(nextImageId.current, taken)
    if (picked === undefined) {
      showFlash('Could not attach image (no free image id)', 3)
      return undefined
    }
    if (!isPasteId(nextImageId.current)) nextImageId.current = 1
    nextImageId.current = picked.next
    const before = draftSnapshot()
    imageStore.current.set(picked.id, image)
    const token = formatImagePill(picked.id)
    undoStack.current.record(before)
    if (options.replaceRange === undefined) {
      edit((value, position) => insertText(value, position, token), 'none')
    } else {
      const { start, end } = options.replaceRange
      edit((value, position) => {
        const from = Math.max(0, Math.min(start, value.length))
        const to = Math.max(from, Math.min(end, value.length))
        return { value: value.slice(0, from) + token + value.slice(to), position: from + token.length }
      }, 'none')
    }
    if (options.flash !== false) showFlash(`Attached ${token}`, 2)
    return picked.id
  }

  /** Ctrl+V / Alt+V: read the clipboard off the event loop, guarded against overlap. */
  const triggerClipboardImage = (): void => {
    if (clipboardReadInFlight.current) return
    clipboardReadInFlight.current = true
    const startedSession = controller.getSnapshot().sessionId
    void (async () => {
      try {
        const result = await readClipboardImage()
        if (isTuiExiting()) return
        if (controller.getSnapshot().sessionId !== startedSession) return
        if (!result.ok) {
          showFlash(result.message.length > 0 ? result.message : 'Clipboard has no image', 4)
          return
        }
        attachImage(result.image)
      } catch (error) {
        if (controller.getSnapshot().sessionId === startedSession) {
          showFlash(`Clipboard image failed: ${typeError(error)}`, 4)
        }
      } finally {
        clipboardReadInFlight.current = false
      }
    })()
  }

  /**
   * Insert pasted text into the prompt. A big multi-line paste collapses into a
   * `[Pasted #N · M lines]` pill whose verbatim text lives in `pasteStore` until the
   * prompt is submitted or handed to `$EDITOR`; anything smaller lands inline.
   */
  const insertPastedText = (pasted: string): void => {
    // A dropped or bracketed-pasted local image path attaches as `[Image #N]` instead of
    // raw path text; invalid/oversized files warn without attaching bad data.
    const cwd = controller.getSnapshot().cwd
    const droppedPath = resolveDroppedImagePath(pasted, cwd)
    if (droppedPath !== undefined) {
      const loaded = loadImageFile(droppedPath, cwd)
      if (!loaded.ok) {
        showFlash(`Could not attach image: ${conciseImageLoadMessage(loaded.message)}`, 4)
        return
      }
      attachImage(loaded.image)
      return
    }
    const staged = stagePastedText(pasted)
    if (staged.folded) {
      edit((value, position) => insertText(value, position, staged.text))
      showFlash(`Folded ${staged.lines} pasted lines (Ctrl+G to edit)`, 3)
      return
    }
    if (staged.idExhausted) {
      // Every id in the allocation window is taken by a literal token in the draft: keep
      // the paste inline rather than minting an indistinguishable pill or clobbering one.
      edit((value, position) => insertText(value, position, pasted))
      showFlash('Pasted inline (no free pill id)', 3)
      return
    }
    edit((value, position) => insertText(value, position, pasted))
  }

  // ---- what the screen shows (computed before keys so handlers see the same layout) ----------------------------- //
  const approval = state.pendingApproval
  /**
   * The id of the approval the controller is asking about *right now*. A key handled in the
   * same tick as a replaced or newly arrived approval still closes over the previous
   * render's `approval`, so the id — and with it the selected row — has to come from the
   * live snapshot, not from that closure (re-audit R01).
   */
  const liveApprovalId = (): string | undefined => controller.getSnapshot().pendingApproval?.id
  /**
   * Whether the approval this render painted is still the request the controller is asking
   * about. Every action on the modal — navigation, confirmation, cancellation, a click —
   * requires it: a key handled against a request that has since been replaced is a no-op
   * until the new request has painted and received its own action (Round-4 T01).
   */
  const paintedApprovalLive = (): boolean => approval !== undefined && approval.id === liveApprovalId()
  /**
   * The approval row a key must act on: the synchronous ref when it belongs to the live
   * request, the first row otherwise — a coalesced `↓` + Enter then confirms the row the
   * arrows just moved to, and a replaced approval never carries the old row over.
   */
  const approvalSelection = (): number => {
    const id = liveApprovalId()
    if (id === undefined) return 0
    return ui.get().approvalChoice.id === id ? ui.get().approvalChoice.index : 0
  }
  /**
   * Move the approval selection: the ref updates in the same tick, so a coalesced `↓` +
   * Enter (or a click on a row then Enter) confirms the row the user moved to. The tick
   * schedule only paints it.
   *
   * The move is scoped to the request this render painted: an arrow (or a press) computed
   * against a request that has been replaced moves nothing, so a selection armed for A can
   * never carry over to B (Round-4 T01).
   */
  const selectApprovalRow = (index: number): void => {
    const id = approval?.id
    if (id === undefined || id !== liveApprovalId()) return
    if (ui.get().approvalChoice.id === id && ui.get().approvalChoice.index === index) return
    ui.patch({ approvalChoice: { id, index } })
  }
  // The active profile may rename the request and offer its own choices (Flare's
  // `Allow for session`); the core only knows the protocol's own outcomes. The result is
  // memoised per request identity: a 1 MB reason would otherwise be re-parsed and re-split
  // into preview rows on every timer tick and keypress while the modal sits open.
  const approvalViewKey = approval === undefined
    ? ''
    : `${approval.id}\u0000${approval.toolName}\u0000${approval.callId ?? ''}\u0000${profile?.id ?? ''}\u0000${state.bridgeMethods.join(',')}\u0000${approval.reason ?? ''}`
  if (approvalViewMemo.current?.key !== approvalViewKey) {
    approvalViewMemo.current = {
      key: approvalViewKey,
      view: approval === undefined ? undefined : profile?.approval?.customizeApproval?.(approval, state),
    }
  }
  const approvalView = approvalViewMemo.current?.view
  const approvalName = approval === undefined ? '' : (approvalView?.title ?? approval.toolName)
  const approvalSubtitle = approvalView?.subtitle ?? approval?.reason
  // The profile may spell out what is being approved; otherwise the core reads the
  // command or path off the tool call the request belongs to. The RAW rows go to the picker:
  // `chrome.ts` caps, escapes and warns them once per `(approvalId, previewText, width,
  // title, subtitle)` — normalising here as well would escape a huge payload twice per frame.
  const approvalPreviewRows = approval === undefined
    ? undefined
    : (approvalView?.preview ?? approvalPreview(approval, state.items))
  /**
   * The picker this frame paints.
   *
   * For a non-approval picker the `gen` of the instance it came from rides along, so a key
   * or click handler can tell whether the frame it belongs to is still the open instance or
   * has been replaced since (Round-4 T02).
   */
  const activePicker: (Picker & { gen?: number }) | undefined = approval !== undefined
    ? {
        action: 'approval', approvalId: approval.id, title: `Allow ${approvalName}?`,
        ...(approvalSubtitle === undefined ? {} : { subtitle: approvalSubtitle }),
        ...(approvalPreviewRows === undefined ? {} : { preview: approvalPreviewRows }),
        rows: [
          { label: 'Allow once', value: 'allowed-once' },
          ...(approvalView?.extraChoices ?? []),
          { label: 'Reject', value: 'rejected' },
        ],
        // The painted row comes from the snapshot only when it belongs to this request: an
        // approval that just replaced another starts on its own first row even before the
        // resetting effect runs (re-audit R01).
        index: uiState.approvalChoice.id === approval.id ? uiState.approvalChoice.index : 0,
        filter: '', filterable: false,
      }
    : picker === undefined
      ? undefined
      // `/config`'s rows hold live values: recompute them each render so a toggle is
      // visible in the panel without closing it.
      : picker.action === 'config' ? { ...picker, rows: configRows() } : picker
  activePickerRef.current = activePicker !== undefined
  // The picker's rows share the terminal with the transcript, the two rules and the input:
  // a short terminal gets a shorter list rather than a list that pushes its own selection
  // off the screen. A prominent preview (an approval's command or path) takes its rows out
  // of that same budget, so the choices stay on screen beside it.
  //
  // The picker is given a hard row budget (`rows - 1`, leaving the separator row above it)
  // and reserves its own chrome — title, EVERY option row, the key hint, and a notice when
  // the preview does not fit — before any preview rows. The 3-row transcript floor is only
  // kept when the modal's essentials still fit above it, so a 20x9 or 20x8 terminal shrinks
  // the preview (or shows "… hidden (v)") instead of overflowing the frame and overlapping
  // the transcript. `v` in the approval modal opens the full-command inspect view.
  // The `v` inspect view scrolls EXACTLY the wrapped row list the modal paints at this width
  // — its `⚠ contains control characters` warning row (raised by a title or reason with
  // control characters) and any wrapping of it included. Counting the normalised preview
  // alone was short by those painted rows, so `End` stopped one or two rows before the tail.
  const approvalPreviewRowsTotal = activePicker === undefined ? 0 : pickerPreviewRowCount(activePicker, width)
  // Both dispatch paths (keyboard and pointer confirmation) read this count synchronously;
  // the painted frame's count is the authority the inspect view was opened against.
  approvalPreviewRowsRef.current = approvalPreviewRowsTotal
  const approvalInspectActive = approval !== undefined && approvalInspect && approvalPreviewRowsTotal > 0
  const pickerMaxLines = activePicker === undefined ? undefined : pickerLineBudget(activePicker, width, rows)
  const pickerViewOptions: PickerView = {
    ...(pickerMaxLines === undefined ? {} : { maxLines: pickerMaxLines }),
    reserveLines: 3,
    inspect: approvalInspectActive,
    inspectScroll: approvalInspectScroll,
  }
  const pickerBudget = Math.max(2, Math.min(12, rows - 8))
  const pickerView = activePicker === undefined
    ? undefined
    : pickerLines(activePicker, palette, width, pickerBudget, PREVIEW_MAX_ROWS, pickerViewOptions)
  const folds = { reasoning: reasoningOpen, tools: toolOpen, turns: turnOpen }
  // The fullscreen timeline rail owns the two rightmost columns: the transcript is laid
  // out one narrower so a rail cell can never push a row onto a second screen line.
  // With `timelineRail: 'off'` (or a narrow terminal) the columns are reclaimed instead.
  const railWidth = railColumns(width, fullscreen, timelineRailMode)
  const contentWidth = width - railWidth
  // One transcript, one renderer: `buildLogLinesSplit` with `includeStreaming` projects the
  // settled items AND the transient streaming tail (`state.live` / `state.draft`) through
  // the same `TurnBlock` projection, the same block renderers and the same inter-block
  // spacer composer, so a live block and its settled counterpart occupy the very same rows
  // (no spacer pops in on settle, and no ` ├─ ` flashes to ` │  `). Its `liveStart` splits
  // the rows that can no longer change — inline mode feeds those to `<Static>`, which
  // prints each row once and can never take it back — from the rows still moving (a running
  // tool call, a worker lane, a `/btw` card that has not settled, the streaming tail), which
  // belong in the live region.
  // The wall clock reaches the transcript so a running worker or subagent lane animates its
  // spinner and elapsed time while it waits on a tool call; only the mutable tail is
  // re-rendered on a clock tick when such a lane is animating, and settled turns stay
  // memoized (`src/ui/lines.ts`).
  const clockNow = Date.now()
  const transcript = buildLogLinesSplit(
    state, contentWidth, expanded, palette, folds, renderCache.current, profile, clockNow,
    { includeStreaming: true, rail: turnRail, banner: bannerStyle, density, timestamps },
  )
  const liveStart = Math.min(transcript.liveStart, transcript.lines.length)
  const committedLines = liveStart >= transcript.lines.length ? transcript.lines : transcript.lines.slice(0, liveStart)
  const liveTail = liveStart >= transcript.lines.length ? [] : transcript.lines.slice(liveStart)
  // No copy when nothing is live: the cached transcript array is used as-is, so a frame
  // that only moved the clock touches no transcript rows at all.
  const logLines = transcript.lines
  /**
   * The matches of `query` over `lines`, answered from {@link searchMemo} when the very same
   * pair was just scanned: `updateSearch` computes the matches of the query it is about to
   * set, so the render that follows reuses that pass instead of scanning the transcript a
   * second time for the same query (v0.5.6 Phase 2). The transcript's rows are the cache
   * key too: a render whose rows changed (a new item, a fold, a resize) rescans.
   */
  const matchesFor = (lines: readonly RenderedLine[], query: string): SearchMatch[] => {
    if (query.length === 0) return []
    const cached = searchMemo.current
    if (cached !== undefined && cached.lines === lines && cached.query === query) return cached.matches
    const matches = findMatches(lines, query)
    searchMemo.current = { lines, query, matches }
    return matches
  }
  // Ctrl+F: matches across the whole transcript. The visible window is highlighted, and
  // the active one is scrolled to the middle by the jump helpers below. Memoised on the
  // transcript rows and the query: the 50 ms activity tick and every unrelated keystroke
  // re-render this component, and a full-transcript scan on each of those would cost more
  // than the search itself (v0.5.6 Phase 2).
  const searchMatches = useMemo(
    () => (searchOpen && searchQuery.length > 0 ? matchesFor(logLines, searchQuery) : []),
    [searchOpen, searchQuery, logLines],
  )
  let lastUserId: number | undefined
  for (const item of state.items) if (item.kind === 'user') lastUserId = item.id
  const activeTurnCollapsed = lastUserId !== undefined && turnOpen.get(lastUserId) === false
  const activity = activePicker === undefined && !activeTurnCollapsed
    ? activityLines(state, palette, width, clockNow, profile, turnRail, density)
    : []
  // Follow-up prompts queued while a turn was busy (Tab): shown above the input so the
  // queue is never a hidden secret, until the turn drains it or the user pops/clears it.
  const queueView = queuedPromptLines(state.queuedPrompts ?? [], width)
  /**
   * The composer popups for one (draft, caret) pair: the `/` command menu and the `@` file
   * menu, each with the row its index selects.
   *
   * Paint and key dispatch have to agree on which rows exist and which one is selected. The
   * render body derives the popups from its React state and the selection ref
   * (`ui.get().popupChoice`); a key handler derives them again from the store snapshot,
   * because one stdin chunk can deliver a bracketed paste and the Enter that ends it — or an
   * arrow and the Enter that follows it — before React re-renders (review B04, re-audit H05,
   * re-audit R02). Both come through here, so Enter dispatches the row the popup would paint
   * for the text that is really in the composer — `/rewind` plus a pasted ` 0` plus Enter
   * used to run `/rewind` (`rewindSession(1)`), not `/rewind 0`, and `↑` + Enter used to run
   * the command the arrow had just moved off.
   *
   * `dismissed` is the Esc state: a slash menu wins over a mention, and either popup stays
   * dismissed until the composer is edited.
   */
  const composerPopups = (
    text: string,
    position: number,
    slashIndex: number,
    fileIndex: number,
    dismissed: { menu: boolean; mention: boolean },
  ): {
    menu: CommandSpec[]
    menuSelection: number
    mentionToken: MentionToken | undefined
    mentionMatches: FileCandidate[]
    mentionSelection: number
  } => {
    const matches = dismissed.menu ? [] : menuMatches(text, nativeCommands, menuCommands, capabilities)
    const slashSelection = Math.min(slashIndex, Math.max(0, matches.length - 1))
    // `@<query>` at the cursor (and no slash menu): the workspace's files, ranked.
    const token = matches.length > 0 || dismissed.mention ? undefined : activeMention(text, position)
    const files = token === undefined
      ? []
      : rankFileCandidates(listWorkspaceFiles(state.cwd, { includeHidden: token.includeHidden === true }), token.query)
    const fileSelection = Math.min(fileIndex, Math.max(0, files.length - 1))
    return {
      menu: matches,
      menuSelection: slashSelection,
      mentionToken: token,
      mentionMatches: files,
      mentionSelection: fileSelection,
    }
  }
  /**
   * Move one popup's selection: the ref updates in the same tick, so a coalesced `↑`/`↓` +
   * Enter (or a click on a row then Enter) runs the row the user moved to (re-audit R02).
   * The tick schedule only paints it.
   */
  const selectPopupRow = (popup: 'menu' | 'mention', index: number): void => {
    if (ui.get().popupChoice[popup] === index) return
    ui.set(prev => ({ ...prev, popupChoice: { ...prev.popupChoice, [popup]: index } }))
  }
  const popups = composerPopups(input, cursor, ui.get().popupChoice.menu, ui.get().popupChoice.mention, {
    menu: menuDismissed,
    mention: mentionDismissed,
  })
  const menu = popups.menu
  const menuSelection = popups.menuSelection
  const mentionToken = popups.mentionToken
  const mentionMatches = popups.mentionMatches
  const mentionSelection = popups.mentionSelection
  /** Which panel owns the bottom rows right now (`'none'` when only the plain footer paints). */
  const panel: 'none' | Exclude<BottomPanel, 'footer'> = activePicker !== undefined
    ? 'picker'
    : searchOpen
      ? 'search'
      : menu.length > 0
        ? 'menu'
        : mentionToken !== undefined && mentionMatches.length > 0
          ? 'mention'
          : helpOpen ? 'help' : 'none'
  /**
   * A profile's optional dock rows (empty when it offers none or has nothing to show).
   * Pinned between the activity block and the queue strip while no picker/modal, panel,
   * overlay or short-terminal guard owns the frame; never painted inside `<Static>`.
   */
  const dockView = activePicker === undefined && panel === 'none'
    && diffOverlay === undefined && profileOverlay === undefined && rows >= 10
    ? (profile?.chrome?.dockLines?.(state, width) ?? [])
    : []
  const bottomPanel: BottomPanel = panel === 'none' ? 'footer' : panel
  /**
   * The rows the frame can give a popup — the `/` menu or the `@` file menu — spending what
   * the rest of the frame needs first: the activity block, the profile dock, the queue
   * strip, the two rules, a one-row composer and the transcript floor (re-audit H04).
   *
   * A popup's choice rows and its pagination footer are one block at the bottom of the
   * frame. Painting a full eight-row menu plus its footer on a short terminal
   * overflowed the frame, so Ink scrolled the rows above it off the screen while the click
   * hit map still read the popup from where it would have been — and a click on the visible
   * `1 of 23 · ↑↓ for more` footer ran a hidden command. The budget is handed to the
   * renderers, so the painted rows and the hit map come from the same bounded slice.
   */
  // An attached-image summary row is part of the composer's row budget, so a popup opened
  // above a composer carrying images does not overflow the frame by that one row.
  const composerImageRows = input.length > 0 && attachedImagesInDraft(input, imageStore.current).length > 0 ? 1 : 0
  const popupRows = Math.max(
    1,
    rows - (activity.length + dockView.length + queueView.length + 2 + 1 + composerImageRows + MIN_TRANSCRIPT_ROWS),
  )
  const menuView = menu.length > 0
    ? menuLines(input, palette, width, menuSelection, nativeCommands, menuCommands, capabilities, popupRows)
    : []
  const mentionView = mentionToken === undefined || mentionMatches.length === 0
    ? []
    : fileMenuLines(mentionMatches, mentionToken.query, palette, width, mentionSelection, popupRows)
  /** Accept the highlighted file: `@path ` for a file, `@dir/` to keep drilling down. */
  const acceptMention = (candidate: FileCandidate): void => {
    // The live draft, not the render's — and the live token with it: a click or an Enter
    // that lands in the same stdin chunk as a paste must complete that paste's text at its
    // own `@`, not at the offsets the last render saw (review B04, re-audit H05: accepting
    // a file after `@` + pasted `beta` spliced the pre-paste match into the draft).
    const composer = ui.get().input
    const token = activeMention(composer, ui.get().cursor)
    if (token === undefined) return
    // A line range after the cursor (`@cli|:10-50`) is part of the token being replaced:
    // completing a file keeps it (`@src/cli.ts:10-50 `); completing a directory drops it
    // (`@src/`). `@!` is also inside token.start..token.end, so the replacement removes it.
    const lineSuffix = token.lineSuffix ?? ''
    let replaceEnd = token.end
    if (lineSuffix.length > 0) {
      let end = token.end
      while (end < composer.length && !/\s/.test(composer[end] ?? '')) end += 1
      if (composer.slice(end - lineSuffix.length, end) === lineSuffix) replaceEnd = end
    }
    if (candidate.kind === 'file' && isImagePath(candidate.path)) {
      const loaded = loadImageFile(candidate.path, controller.getSnapshot().cwd)
      if (!loaded.ok) {
        showFlash(`Could not attach image: ${conciseImageLoadMessage(loaded.message)}`, 4)
        return
      }
      attachImage(loaded.image, { replaceRange: { start: token.start, end: replaceEnd } })
      return
    }
    const fragment = candidate.kind === 'directory'
      ? `@${candidate.path}/`
      : `@${candidate.path}${lineSuffix} `
    const next = `${composer.slice(0, token.start)}${fragment}${composer.slice(replaceEnd)}`
    if (next !== composer) undoStack.current.record(draftSnapshot())
    setDraft(next, token.start + fragment.length)
    prunePasteStore(next)
    pruneImageStore(next)
    updateHistoryIndex(null)
    draftPills.current = undefined
    draftImages.current = undefined
    setMenuDismissed(false)
    setMentionDismissed(false)
  }
  const helpGrid = helpGridLines(palette, width, rows, helpPage, busy, shortcuts)
  // A flash of our own wins; otherwise a controller hint (`still running`,
  // `switching session`) lands in the same warn-coloured slot — a refused key used to be
  // completely silent because nothing rendered `state.hint`.
  const hint = flash !== undefined && flash.until > Date.now()
    ? { text: flash.text, flash: true }
    : state.hint.length > 0
      ? { text: state.hint, flash: true }
      : { text: '? for shortcuts', flash: false }
  const footerView = [footerLine(state, palette, width, hint, Date.now(), profile, footerStyle)]

  const rule: RenderedLine = { spans: [{ text: '─'.repeat(width), color: input.startsWith('!') ? 'shell' : 'rule' }] }
  /**
   * This frame is the view that now owns the bottom rows: whatever transition ran while it
   * was being built is committed, so bottom-row hit-testing is live again (Round-4 T04).
   * `panel` lives outside the snapshot, so this write repaints nothing and keeps the
   * `useSyncExternalStore` snapshot reference stable across render and commit.
   */
  ui.setPanel(bottomPanel)
  const bottomLines: RenderedLine[] = bottomPanel === 'picker'
    ? []
    : bottomPanel === 'search'
      // Search owns the bottom row while it is open: the query, the match count and the
      // keys that move between matches.
      ? [searchBarLine(searchQuery, searchMatches.length, searchIndex, width)]
      : bottomPanel === 'menu'
        ? menuView
        : bottomPanel === 'mention'
          ? mentionView
          : bottomPanel === 'help' ? helpGrid.lines : footerView
  /**
   * The composer, bounded and scrolled to the caret (review S13).
   *
   * A long wrapped draft used to grow the composer without limit: on a 40x10 terminal it
   * pushed the transcript off the frame (breaking the 1-row fullscreen invariant) and left
   * neither the end of the draft nor the cursor on screen. The rows are capped at
   * {@link MAX_COMPOSER_ROWS} and at whatever the frame has left after the rest of the
   * chrome and a {@link MIN_TRANSCRIPT_ROWS} transcript floor, then windowed so the row
   * carrying the cursor — and, with the caret at the end, the newest text — stays visible.
   */
  const inputView: RenderedLine[] = (() => {
    const composerImages = attachedImagesInDraft(input, imageStore.current)
    const imageSummary = composerImages.length > 0
      ? fitText(composerImages.map(entry => formatImageBadge(entry.id, entry.image)).join(' '), Math.max(4, width - 2))
      : undefined
    const placeholder = state.switching
      ? 'Switching session…'
      : busy
        // Enter steers the running turn, Tab queues a follow-up to send once it completes.
        ? (profile?.chrome?.busyPlaceholder?.(state) ?? 'Steer (Enter) · queue next (Tab)')
        : 'Ask anything · / commands · @ files'
    if (input.length === 0) {
      return [{ spans: [
        { text: '› ', color: 'accent', bold: true },
        { text: ' ', inverse: true },
        { text: ` ${placeholder}`, dim: true },
      ] }]
    }
    // Segment the whole draft (not the two slices around the cursor) so a pill stays one
    // styled run even when the cursor sits inside it or at either edge.
    const at = input[cursor]
    const spans: Span[] = []
    let offset = 0
    for (const segment of segmentTextWithComposerPills(input, pasteStore.current, imageStore.current)) {
      const start = offset
      const end = offset + segment.text.length
      offset = end
      const pill: Partial<Span> = segment.isPill ? { color: 'accent', bg: 'band' } : {}
      if (at === undefined || cursor < start || cursor >= end) {
        spans.push({ text: segment.text, ...pill })
        continue
      }
      const beforeLen = cursor - start
      if (beforeLen > 0) spans.push({ text: segment.text.slice(0, beforeLen), ...pill })
      spans.push({ text: at, inverse: true, ...pill })
      const afterText = segment.text.slice(beforeLen + 1)
      if (afterText.length > 0) spans.push({ text: afterText, ...pill })
    }
    if (at === undefined) spans.push({ text: ' ', inverse: true })
    const wrapped = wrapParagraphs(spans, Math.max(4, width - 2))
    // The wrapped row carrying the caret: the one holding the inverse cursor cell (a caret
    // at the end of the draft is drawn as a trailing inverse space).
    let cursorRow = wrapped.length - 1
    for (let index = 0; index < wrapped.length; index += 1) {
      if ((wrapped[index]?.spans ?? []).some(span => span.inverse === true)) { cursorRow = index; break }
    }
    // Rows the frame paints whatever the composer does: the activity block, the profile
    // dock, the queue strip, the two rules and the bottom block. The composer takes what
    // is left — capped, and leaving the transcript its floor while the frame has room.
    const chrome = activity.length + dockView.length + queueView.length + 1 + 1 + bottomLines.length
    const available = Math.max(1, rows - chrome)
    const summaryRows = imageSummary === undefined ? 0 : 1
    const maxRows = Math.max(1, Math.min(MAX_COMPOSER_ROWS - summaryRows, available - MIN_TRANSCRIPT_ROWS - summaryRows))
    const height = Math.min(wrapped.length, maxRows)
    // Scroll so the caret row is inside the window; at the tail that shows the newest text.
    const first = Math.max(0, Math.min(cursorRow - (height - 1), wrapped.length - height))
    const draftRows = wrapped.slice(first, first + height).map((line, index) => ({
      spans: [
        { text: first + index === 0 ? '› ' : '  ', ...(first + index === 0 ? { color: 'accent', bold: true } : {}) },
        ...line.spans,
      ],
    }))
    if (imageSummary !== undefined) {
      draftRows.push({
        spans: [
          { text: '  ', dim: true },
          { text: imageSummary, color: 'accent' },
        ],
      })
    }
    return draftRows
  })()
  const pickerOpen = activePicker !== undefined && pickerView !== undefined
  const fixedLines = pickerOpen
    ? 1 + pickerView.lines.length
    : activity.length + dockView.length + queueView.length + 1 + inputView.length + 1 + bottomLines.length
  // The fullscreen frame paints exactly `rows` rows: the transcript takes what the chrome
  // leaves, down to 0 on a tiny terminal. A picker owns the hard budget (`rows - 1`), and a
  // bounded composer means neither case needs a forced floor that would push past the frame.
  const viewportHeight = Math.max(0, rows - fixedLines)
  const slice = sliceViewport(logLines, viewportHeight, anchor)

  // The timeline rail: only worth its two columns on a terminal wide enough to spare
  // them, with more than one turn and a transcript that actually scrolls. With
  // `timelineRail: 'off'` no columns were reserved and no rail (or mouse hit-test) exists.
  const rail = fullscreen && railWidth > 0 && railEligible({
    turnCount: transcript.turnOffsets.length,
    width,
    viewportHeight,
    contentHeight: logLines.length,
    timelineRail: timelineRailMode,
  })
    ? computeRail(transcript.turnOffsets.map(turn => ({ line: turn.line })), slice.above, viewportHeight, slice.maxTop)
    : undefined

  /** Scroll so `row` sits in the middle of the viewport (or to the tail when it is there). */
  const jumpToRow = (row: number): void => {
    const top = Math.min(slice.maxTop, Math.max(0, row - Math.floor(viewportHeight / 2)))
    setAnchor(top >= slice.maxTop ? null : top)
  }

  /**
   * Alt+↑ / Alt+↓: step between user turns. The turn being read is the one the viewport
   * top sits in; ↑ goes to the one before it (the top when there is none), ↓ to the one
   * after it — past the last turn the viewport returns to the tail.
   */
  const jumpTurn = (direction: -1 | 1): void => {
    const turns = transcript.turnOffsets
    if (turns.length === 0) return
    const currentTop = anchor ?? slice.maxTop
    let currentIndex = -1
    for (let index = 0; index < turns.length; index += 1) {
      const turn = turns[index]
      if (turn !== undefined && turn.line <= currentTop) currentIndex = index
    }
    if (direction < 0) {
      if (currentIndex <= 0) { setAnchor(0); return }
      const target = turns[currentIndex - 1]
      if (target === undefined) return
      setAnchor(target.line >= slice.maxTop ? null : target.line)
      return
    }
    const target = turns[currentIndex + 1]
    if (target === undefined) { setAnchor(null); return }
    setAnchor(target.line >= slice.maxTop ? null : target.line)
  }

  /** Type into the search: the newest match (the one nearest the tail) becomes active. */
  const updateSearch = (next: string): void => {
    // The ref updates in this same tick, so a coalesced chunk typing several characters
    // reads the query each previous character produced instead of the pre-open '' (H02).
    // Through the memo: the render the patch schedules asks for the same query over the
    // same rows, and `matchesFor` hands it this pass instead of scanning again.
    const matches = matchesFor(logLines, next)
    const index = Math.max(0, matches.length - 1)
    ui.set(prev => ({ ...prev, search: { ...prev.search, query: next, index } }))
    const match = matches[index]
    if (match !== undefined) jumpToRow(match.row)
  }

  /** Enter / Ctrl+N / ↓ (step 1) or Ctrl+P / ↑ (step -1) through the matches. */
  const stepSearch = (step: number): void => {
    // The live query and active match, not the painted ones: a coalesced `Ctrl+F` + `↓` +
    // `Enter` chunk steps the matches the search bar now shows (H02).
    const { query, index: current } = ui.get().search
    const matches = matchesFor(logLines, query)
    const count = matches.length
    if (count === 0) return
    const next = (current + step + count) % count
    ui.patch({ search: { ...ui.get().search, query, index: next } })
    const match = matches[next]
    if (match !== undefined) jumpToRow(match.row)
  }

  const indicator = (below: number): RenderedLine => ({
    spans: [{ text: `  ↓ ${below} newer lines · scroll down, PgDn or End`, dim: true }],
    click: { kind: 'tail' },
  })
  const visibleLines = slice.lines.map((line, index) => index === slice.lines.length - 1 && slice.below > 0 ? indicator(slice.below) : line)

  const pickerTop = viewportHeight + 1
  // The rows above the popup, in paint order: the transcript viewport, the activity block,
  // the profile dock, the queue strip (parked or waiting follow-ups), the rule, the
  // composer, the rule. The dock and queue strip are row-variable, so leaving either out
  // shifted every popup hit-test and made a click run a different command than the one
  // under the pointer (review S09).
  const menuTop = viewportHeight + activity.length + dockView.length + queueView.length + 1 + inputView.length + 1
  // The window each popup paints, from the same budget its rows were rendered with: the
  // debug layout reports what is actually on screen, footer included (re-audit H04).
  const menuWindow = menu.length > 0 ? popupWindow(menu.length, menuSelection, popupRows) : undefined
  const menuStart = menuWindow?.start ?? 0
  const menuRowCount = menuWindow === undefined ? 0 : menuWindow.end - menuWindow.start + (menuWindow.footer ? 1 : 0)
  // The `@` popup shares the slash menu's slot, so a click picks a file the same way.
  const mentionTop = menuTop
  const mentionWindow = mentionView.length > 0
    ? popupWindow(mentionMatches.length, mentionSelection, popupRows)
    : undefined
  const mentionStart = mentionWindow?.start ?? 0
  /**
   * The popup whose rows are actually painted at the bottom of the frame — the `/` command
   * menu or the `@` file menu — with the row its block starts on.
   *
   * `undefined` while another view owns those rows: the `Ctrl+F` search bar, the `?` help
   * grid, a picker, or the plain footer. A mouse press reads this rather than the popup
   * state, so a click on a painted search bar can never arm the hidden menu underneath it
   * (re-audit R03).
   */
  const paintedPopup: { kind: 'menu' | 'mention'; rows: readonly RenderedLine[]; top: number } | undefined =
    bottomPanel === 'menu'
      ? { kind: 'menu', rows: menuView, top: menuTop }
      : bottomPanel === 'mention'
        ? { kind: 'mention', rows: mentionView, top: mentionTop }
        : undefined
  /**
   * What one row of the painted popup stands for: the command name it would run, or the
   * file path it would accept. A mouse press records it and the release demands to find the
   * very same target still painted on that row (re-audit R04).
   */
  const popupTargetIdentity = (kind: 'menu' | 'mention', index: number): string | undefined =>
    kind === 'menu' ? menu[index]?.name : mentionMatches[index]?.path
  /**
   * The painted state of one popup, as a signature a held mouse press can compare against:
   * which view owns the rows, the terminal size the rows were wrapped to, the draft and caret
   * (a query typed while the button is held), and the exact list of rows on screen.
   *
   * The selection is deliberately left out: pressing a row selects it, and that repaint must
   * not invalidate its own release.
   */
  const popupSignature = (kind: 'menu' | 'mention'): string => {
    const composer = { value: ui.get().input, position: ui.get().cursor }
    const items = kind === 'menu'
      ? menu.map(match => match.name)
      : mentionMatches.map(candidate => `${candidate.kind}:${candidate.path}`)
    return [
      kind, bottomPanel, String(width), String(rows),
      composer.value, String(composer.position), items.join('\u0000'),
    ].join('\u0001')
  }
  // Another view taking the bottom rows over (search, help, a picker, the diff overlay) ends
  // any pending popup press: its release belongs to rows that are no longer painted there
  // (re-audit R03).
  useEffect(() => { popupPress.current = undefined }, [bottomPanel])
  /**
   * The choice a screen row names in one of the popups, read off the rows actually drawn:
   * `selectable` is set by the renderer on the rows that stand for a match, and absent on
   * the pagination footer (`3 of 24 · ↑↓ for more`) and any other chrome row, which is what
   * keeps a click on the footer from dispatching a hidden command.
   */
  const popupChoiceAt = (rows: readonly RenderedLine[], top: number, y: number): number | undefined => {
    const offset = y - top
    if (offset < 0 || offset >= rows.length) return undefined
    return rows[offset]?.selectable
  }
  /** Whether a row lies inside the popup block (a selectable row or its footer). */
  const inPopupBlock = (rows: readonly RenderedLine[], top: number, y: number): boolean =>
    rows.length > 0 && y >= top && y < top + rows.length

  const debugLayout = process.env.DSH_TUI_DEBUG_LAYOUT
  useEffect(() => {
    if (debugLayout === undefined) return
    const debugLines = selection === undefined ? visibleLines : applySelection(visibleLines, selection)
    writeFileSync(debugLayout, JSON.stringify({
      rows: debugLines.map((line, row) => ({
        row,
        text: line.spans.map(span => span.text).join('').trimEnd(),
        click: line.click ?? null,
        inverse: line.spans.some(span => span.inverse === true),
      })),
      flash: flash !== undefined && flash.until > Date.now() ? flash.text : null,
      selection: selection ?? null,
      picker: activePicker !== undefined && pickerView !== undefined
        ? { top: pickerTop, lineRows: pickerView.lineRows, lines: pickerView.lines.map(line => line.spans.map(span => span.text).join('').trimEnd()) }
        : null,
      menu: menu.length > 0 ? { top: menuTop, start: menuStart, rows: menuRowCount } : null,
      mention: mentionView.length > 0
        ? { top: mentionTop, start: mentionStart, rows: mentionView.length, query: mentionToken?.query ?? '' }
        : null,
    }), 'utf8')
  })

  const selectionLine = (row: number): string => lineText(visibleLines[row])
  /** The row's decoration width (gutter/indent): a word or line range starts at its text. */
  const selectionDecor = (row: number): number => decorWidth(visibleLines[row])
  const pointAt = (x: number, y: number): SelectionPoint | undefined => {
    if (y < 0 || y >= visibleLines.length) return undefined
    const lineWidth = cellWidth(selectionLine(y))
    return { row: y, col: Math.max(0, Math.min(x, lineWidth)) }
  }
  const computeGestureSelection = (gesture: SelectionGesture, x: number, y: number): TextSelection | undefined => {
    const point = pointAt(x, y)
    if (point === undefined) return undefined
    if (gesture.granularity === 'char' || gesture.initial === undefined) {
      return selectionFromPoints(gesture.anchor, point, false)
    }
    const text = selectionLine(point.row)
    const decor = selectionDecor(point.row)
    const range = gesture.granularity === 'word' ? wordRangeAt(text, point.col, decor) : lineRangeAt(text, decor)
    if (range === undefined) return undefined
    const initial = gesture.initial
    const targetStart: SelectionPoint = { row: point.row, col: range.start }
    const before = targetStart.row < initial.start.row || (targetStart.row === initial.start.row && targetStart.col < initial.start.col)
    return before
      ? { start: targetStart, end: initial.end, endBoundary: true }
      : { start: initial.start, end: { row: point.row, col: range.end }, endBoundary: true }
  }
  const copySelectedText = (text: string | undefined): void => {
    if (text === undefined || text.length === 0) return
    process.stdout.write(`\x1b]52;c;${Buffer.from(text).toString('base64')}\x07`)
    showFlash(`Copied ${text.length} characters`, 2)
  }
  const handleClickTarget = (target: ClickTarget): void => {
    if (target.kind === 'tail') { setAnchor(null); return }
    if (target.kind === 'reasoning') {
      setReasoningOpen(current => new Map(current).set(target.id, !target.expanded))
      return
    }
    if (target.kind === 'turn') {
      setTurnOpen(current => new Map(current).set(target.id, !target.expanded))
      return
    }
    setToolOpen(current => new Map(current).set(target.key, !target.expanded))
  }

  const handleMouse = (event: SgrMouseEvent): void => {
    if (!fullscreen || !mouseCapture) return
    /**
     * Whether the bottom rows of the frame this closure painted are still the view that owns
     * them now. A transition (search opening, a picker opening or closing, the help grid, the
     * diff overlay, a session switch) records where it is heading the instant it begins, so
     * a press or release arriving before the repaint finds the mirror disagreeing with the
     * painted panel and hits nothing until a frame painted the new view (Round-4 T04).
     */
    const panelHit = ui.getPanel() === bottomPanel
    const direction = wheelDirection(event.button)
    const liveOverlayForMouse = controller.getSnapshot()
    const overlayPreemptedForMouse = liveOverlayForMouse.pendingApproval !== undefined
      || liveOverlayForMouse.pendingQuestion !== undefined
    if (profileOverlayRef.current !== undefined && !overlayPreemptedForMouse) {
      // The generic profile overlay owns the wheel too: scroll it and swallow every event.
      if (direction !== undefined) {
        const step = 3 * ((event.button & 8) !== 0 ? 5 : 1)
        setProfileOverlay(current => {
          if (current === undefined) return current
          const lines = profileOverlayTabLines(current.spec, current.tabIndex, width)
          const base = clampOverlayScroll(current.scroll, lines.length, overlayViewport)
          return { ...current, scroll: clampOverlayScroll(base + direction * step, lines.length, overlayViewport) }
        })
      }
      return
    }
    if (diffOverlay !== undefined && !overlayPreemptedForMouse) {
      // The overlay owns the wheel while it is open: it scrolls the diff, nothing else.
      if (direction !== undefined) {
        const step = 3 * ((event.button & 8) !== 0 ? 5 : 1)
        setDiffOverlay(current => {
          if (current === undefined) return current
          // Reuse the memoised rows (`overlayLines` above): rebuilding a 512 KiB overlay on
          // every wheel tick would burn a frame for a scroll whose data did not change.
          const max = overlayMaxScroll
          const base = Math.max(0, Math.min(max, current.scroll))
          return { ...current, scroll: Math.max(0, Math.min(max, base + direction * step)) }
        })
      }
      return
    }
    if (direction !== undefined) {
      // The approval prompt keeps the transcript scrollable (wheel scrolls the buffer; Up/Down or click
      // still choose Allow/Reject). List pickers keep wheel-for-selection.
      if (activePicker !== undefined && pickerView !== undefined && activePicker.action !== 'approval') {
        // The list picker the wheel scrolls is the one open now, not the frame's copy: a
        // wheel notch landing with an arrow key must move the same selection (Round-4 T02).
        const live = ui.get().picker
        if (live === undefined) return
        const shown = pickerShown(live)
        if (shown.length === 0) return
        const pos = Math.max(0, shown.indexOf(live.index ?? -1))
        const next = shown[Math.max(0, Math.min(shown.length - 1, pos + direction))]
        if (next === undefined) return
        setPicker({ ...live, index: next })
        return
      }
      setSelection(undefined)
      selectionGesture.current = undefined
      const lines = 3 * ((event.button & 8) !== 0 ? 5 : 1)
      const delta = direction === -1 ? lines : -lines
      setAnchor(current => {
        const top = current ?? slice.maxTop
        const next = Math.max(0, Math.min(slice.maxTop, top - delta))
        return next >= slice.maxTop ? null : next
      })
      return
    }
    if (event.release) {
      press.current = undefined
      if (activePicker !== undefined) {
        const hit = pickerPress.current
        pickerPress.current = undefined
        if (panelHit && hit !== undefined && hit.x === event.x && hit.y === event.y) {
          // The layout the press was armed on must still be the one painted: a resize between
          // press and release moves the picker's top row, so the release cell names another
          // line — or none at all (Round-5 U02).
          if (hit.cols !== width || hit.rows !== rows || hit.top !== pickerTop) return
          // The row is resolved through the frame's own visible line mapping at the RELEASE
          // coordinates, never by re-reading the index recorded at press time: after a filter
          // edit or a layout change that index names a different row (Round-5 U02).
          const lineIndex = event.y - pickerTop
          const rowAtRelease = lineIndex >= 0 && pickerView !== undefined ? pickerView.lineRows[lineIndex] : undefined
          if (rowAtRelease === undefined || rowAtRelease !== hit.row) return
          // An approval release answers the request the press was armed against: a hold
          // that started on A's modal and ends on B's confirms neither (Round-4 T01).
          if (activePicker.action === 'approval') {
            if (hit.approvalId !== activePicker.approvalId || !paintedApprovalLive()) return
            const row = effectiveRows(activePicker)[rowAtRelease]
            // The row under the press must still stand for the value it was armed on: a
            // repaint the press outlived (the full-command inspect view) confirms nothing
            // (Round-4 T03).
            if (row === undefined || row.value !== hit.value) return
            void choosePicker(activePicker, row)
            return
          }
          // A list-picker release answers the step the press was armed on: the picker open
          // now must be that same instance (`gen`) under the same filter, and the row it
          // lands on must still stand for the value the pressed row named — a hold that
          // started on the rewind target list and ends on the restore-files confirmation's
          // row confirmed that step instead (Round-4 T02, T03), and a filter typed while the
          // button was held renumbered the list (Round-5 U02).
          const live = ui.get().picker
          if (live === undefined || live.gen !== hit.gen || live.gen !== activePicker.gen) return
          if (live.filter !== hit.filter) return
          const row = effectiveRows(live)[rowAtRelease]
          if (row === undefined || row.value !== hit.value) return
          void choosePicker(live, row)
        }
        return
      }
      if (popupPress.current !== undefined) {
        const hit = popupPress.current
        popupPress.current = undefined
        // The choice recorded off the row the press landed on: pressing selects that row,
        // which can scroll the window around it, so re-reading the row under the pointer
        // would commit the neighbour that scrolled into place.
        //
        // It only commits when the very same target is still painted there: the same popup
        // kind, the same command name (or file path) on that row, and the same popup state —
        // view, layout, draft and caret. A query typed while the button was held, a resize, or
        // another view taking the bottom rows over used to run whatever had moved under the
        // pointer (re-audit R03, re-audit R04).
        if (hit.x !== event.x || hit.y !== event.y) return
        if (!panelHit || paintedPopup === undefined || paintedPopup.kind !== hit.kind) return
        if (popupSignature(hit.kind) !== hit.signature) return
        if (popupTargetIdentity(hit.kind, hit.index) !== hit.identity) return
        if (hit.kind === 'menu') {
          submitText(hit.identity)
          return
        }
        const candidate = mentionMatches[hit.index]
        if (candidate !== undefined) acceptMention(candidate)
        return
      }
      const gesture = selectionGesture.current
      selectionGesture.current = undefined
      if (gesture === undefined) return
      if (gesture.moved) {
        const sel = computeGestureSelection(gesture, event.x, event.y)
        if (sel !== undefined) { setSelection(sel); copySelectedText(selectionText(visibleLines, sel)) }
        return
      }
      const clickedLine = visibleLines[event.y]
      const target = clickedLine?.click
      const inCols = clickedLine?.clickCols === undefined
        || (event.x >= clickedLine.clickCols[0] && event.x < clickedLine.clickCols[1])
      if (target !== undefined && inCols) { setSelection(undefined); handleClickTarget(target); return }
      if (gesture.granularity !== 'char' && gesture.initial !== undefined) {
        const sel: TextSelection = { start: gesture.initial.start, end: gesture.initial.end, endBoundary: true }
        setSelection(sel)
        copySelectedText(selectionText(visibleLines, sel))
        return
      }
      setSelection(undefined)
      return
    }
    if (isMotion(event)) {
      const gesture = selectionGesture.current
      if (gesture === undefined) {
        // Hovering a row of the open theme picker moves its highlight there, so a pointer
        // over the list previews each palette live. The row is read off the frame's own
        // line mapping, and only while the painted picker is still the live instance.
        const live = ui.get().picker
        if (panelHit && live?.action === 'theme' && pickerView !== undefined && activePicker?.action === 'theme'
          && live.gen === activePicker.gen && pickerPress.current === undefined) {
          const lineIndex = event.y - pickerTop
          const row = lineIndex >= 0 ? pickerView.lineRows[lineIndex] : undefined
          if (row !== undefined && row >= 0 && row !== live.index && effectiveRows(live)[row] !== undefined) {
            setPicker({ ...live, index: row })
          }
        }
        return
      }
      if (event.x !== gesture.pressX || event.y !== gesture.pressY) gesture.moved = true
      if (gesture.moved) {
        lastTextClick.current = undefined
        const sel = computeGestureSelection(gesture, event.x, event.y)
        if (sel !== undefined) setSelection(sel)
      }
      return
    }
    if (!isLeftButton(event)) return
    press.current = { x: event.x, y: event.y }
    if (panelHit && activePicker !== undefined && pickerView !== undefined) {
      selectionGesture.current = undefined
      setSelection(undefined)
      // A press on the approval modal only arms for the request it painted: after a
      // replacement the visible rows belong to a request the press never saw (Round-4 T01).
      if (activePicker.action === 'approval' && !paintedApprovalLive()) return
      // The list picker this frame painted must still be the one open: a click landing on a
      // frame whose step has already been replaced (`gen` moved on) arms nothing
      // (Round-4 T02).
      const live = activePicker.action === 'approval' ? activePicker : ui.get().picker
      if (live === undefined) return
      if (activePicker.action !== 'approval' && live.gen !== activePicker.gen) return
      const lineIndex = event.y - pickerTop
      const row = lineIndex >= 0 ? pickerView.lineRows[lineIndex] : undefined
      // The row's own value is part of what the press is armed on: the release re-reads it
      // and commits only when the row under the pointer still stands for it (Round-4 T03).
      const rowEntry = row !== undefined && row >= 0 ? effectiveRows(live)[row] : undefined
      if (row !== undefined && rowEntry !== undefined) {
        if (live.action === 'approval') selectApprovalRow(row)
        else setPicker({ ...live, index: row })
        pickerPress.current = {
          x: event.x, y: event.y, row, value: rowEntry.value,
          // The layout and list view the press was armed on: a resize or a filter edit
          // between press and release renumbers what the release cell names (Round-5 U02).
          cols: width, rows, top: pickerTop, filter: live.filter,
          ...(live.action === 'approval' && live.approvalId !== undefined
            ? { approvalId: live.approvalId }
            : { gen: live.gen }),
        }
      }
      return
    }
    if (helpOpen) { selectionGesture.current = undefined; return }
    // Only the popup that is actually painted at the bottom of the frame can be clicked: while
    // the search bar, the help grid or a picker owns those rows the menu underneath is
    // invisible, and arming its targets made a click on the visible search bar run a hidden
    // slash command (re-audit R03) — nor one whose view a transition in flight is already
    // replacing (Round-4 T04).
    if (panelHit && paintedPopup !== undefined && inPopupBlock(paintedPopup.rows, paintedPopup.top, event.y)) {
      selectionGesture.current = undefined
      setSelection(undefined)
      // The row under the pointer names its own choice (no row arithmetic): the pagination
      // footer carries none, so pressing it selects nothing and dispatches nothing.
      const index = popupChoiceAt(paintedPopup.rows, paintedPopup.top, event.y)
      const identity = index === undefined ? undefined : popupTargetIdentity(paintedPopup.kind, index)
      if (index !== undefined && identity !== undefined) {
        selectPopupRow(paintedPopup.kind, index)
        // The press records what the row stands for and the popup it was painted in; the
        // release commits only if that exact target is still there (re-audit R04).
        popupPress.current = {
          x: event.x, y: event.y, kind: paintedPopup.kind, index, identity,
          signature: popupSignature(paintedPopup.kind),
        }
      }
      return
    }
    if (rail !== undefined && event.y >= 0 && event.y < rail.cells.length && event.x >= width - RAIL_WIDTH) {
      // The rail is chrome: a click on it jumps turns instead of starting a selection,
      // so a drag can never pick the rail glyphs up.
      selectionGesture.current = undefined
      setSelection(undefined)
      const cell = rail.cells[event.y]
      if (cell?.targetLine === 'tail') {
        setAnchor(null)
      } else if (typeof cell?.targetLine === 'number') {
        setAnchor(cell.targetLine >= slice.maxTop ? null : cell.targetLine)
      }
      return
    }
    pickerPress.current = undefined
    popupPress.current = undefined
    setSelection(undefined)
    const point = pointAt(event.x, event.y)
    if (point === undefined) { selectionGesture.current = undefined; return }
    // A press that lands on a `ClickTarget` row is a click-to-toggle: the click commits on
    // release, so the mousedown must not arm a word/line selection or advance the
    // double-click chain. Rapid toggles used to poison `lastTextClick`, turn the next press
    // into a line selection over every visible row, and stall Ink's frame for it
    // (v0.5.6 Phase 1, deliverable 5). The char gesture is still recorded, so a drag that
    // starts on the row selects text as soon as the pointer moves.
    const pressedLine = visibleLines[point.row]
    const pressedTarget = pressedLine?.click
    const pressedInCols = pressedLine?.clickCols === undefined
      || (event.x >= pressedLine.clickCols[0] && event.x < pressedLine.clickCols[1])
    if (pressedTarget !== undefined && pressedInCols) {
      selectionGesture.current = {
        anchor: point, focus: point, granularity: 'char', moved: false, pressX: event.x, pressY: event.y,
      }
      return
    }
    const text = selectionLine(point.row)
    const decor = selectionDecor(point.row)
    const word = wordRangeAt(text, point.col, decor)
    const now = Date.now()
    const previous = lastTextClick.current
    const count = word !== undefined && previous !== undefined && now - previous.time <= 500
      && previous.row === point.row && previous.wordStart === word.start && previous.wordEnd === word.end
      ? (previous.count % 3) + 1
      : 1
    lastTextClick.current = word === undefined ? undefined : { time: now, row: point.row, wordStart: word.start, wordEnd: word.end, count }
    const granularity: 'char' | 'word' | 'line' = count === 2 ? 'word' : count === 3 ? 'line' : 'char'
    const lineRange = lineRangeAt(text, decor)
    const initial = granularity === 'word' && word !== undefined
      ? { start: { row: point.row, col: word.start }, end: { row: point.row, col: word.end } }
      : granularity === 'line' && lineRange.end > lineRange.start
        ? { start: { row: point.row, col: lineRange.start }, end: { row: point.row, col: lineRange.end } }
        : undefined
    selectionGesture.current = {
      anchor: initial?.start ?? point, focus: initial?.end ?? point, granularity,
      ...(initial === undefined ? {} : { initial }), moved: false, pressX: event.x, pressY: event.y,
    }
    if (initial !== undefined) setSelection({ start: initial.start, end: initial.end, endBoundary: true })
  }

  const mouseRef = useRef(handleMouse)
  mouseRef.current = handleMouse
  useEffect(() => {
    // Ink drops SGR mouse reports before useInput, so read them off stdin directly (partial frames buffered).
    let pending = ''
    /**
     * One rung of the stdin stream: a parsed mouse event, or the key bytes that surrounded
     * it. Both are pushed in the order they were written, so a chunk can be replayed in the
     * order the terminal sent it (Round-5 U04).
     */
    type StdinRung = { kind: 'mouse'; event: SgrMouseEvent } | { kind: 'keys'; text: string }
    /**
     * The stdin stream, in its original order, waiting to be applied.
     *
     * Ink drops SGR mouse reports before `useInput` and reads keys through a `readable`
     * listener that runs on the next tick, while this `data` listener runs synchronously
     * inside the write that delivered the chunk. Handling the mouse events first reversed
     * `Ctrl+F`-then-click; handling them in a microtask after Ink's keys (Round-4 T04)
     * reversed click-then-Enter — a coalesced Reject click and `\r` approved the request
     * instead of rejecting it (Round-5 U04). So the chunk is recorded in stream order and
     * replayed in it: an `input` listener on Ink's own emitter consumes the keys as Ink
     * dispatches them, first applying every mouse event that preceded them in the stream,
     * and a microtask after Ink's readable pass drains whatever the chunk left behind.
     */
    const stream: StdinRung[] = []
    let draining = false
    const applyMouse = (event: SgrMouseEvent): void => { mouseRef.current(event) }
    /** Apply one key event Ink has just dispatched, after the stream rungs that precede it. */
    const onInkInput = (input: unknown): void => {
      if (typeof input !== 'string' || input.length === 0) return
      let remaining = input
      // Bounded: a malformed or dropped sequence may cost one rung per round.
      for (let guard = 0; guard < 64 && remaining.length > 0; guard += 1) {
        const head = stream[0]
        if (head === undefined) break
        if (head.kind === 'mouse') {
          stream.shift()
          applyMouse(head.event)
          continue
        }
        if (remaining.startsWith(head.text)) {
          remaining = remaining.slice(head.text.length)
          stream.shift()
          continue
        }
        if (head.text.startsWith(remaining)) {
          head.text = head.text.slice(remaining.length)
          remaining = ''
          break
        }
        // The emitted key text and the queued bytes disagree — Ink dropped a sequence it
        // could not name, or flushed a buffered escape as input. Drop the rung so the cursor
        // keeps moving through the stream.
        const before = head.text
        stream.shift()
        const at = remaining.indexOf(before)
        if (at >= 0) remaining = remaining.slice(at + before.length)
      }
    }
    /** After Ink's readable pass: apply any mouse event the stream still holds. */
    const drainStream = (): void => {
      draining = false
      while (stream.length > 0) {
        const rung = stream.shift()
        if (rung?.kind === 'mouse') applyMouse(rung.event)
      }
    }
    const scheduleDrain = (): void => {
      if (draining) return
      draining = true
      queueMicrotask(drainStream)
    }
    const onData = (data: Buffer | string): void => {
      pending += typeof data === 'string' ? data : data.toString('utf8')
      const pattern = /\x1b\[<(\d+);(\d+);(\d+)([Mm])/g
      let last = 0
      for (const match of pending.matchAll(pattern)) {
        const index = match.index ?? 0
        if (index > last) stream.push({ kind: 'keys', text: pending.slice(last, index) })
        const events = parseMouseChunk(match[0])
        if (events !== undefined) for (const event of events) stream.push({ kind: 'mouse', event })
        last = index + match[0].length
      }
      const rest = pending.slice(last)
      if (rest.length > 0) stream.push({ kind: 'keys', text: rest })
      const residual = /^\x1b(?:\[(?:<(?:[0-9;]*)?)?)?$/.test(rest) ? rest : ''
      pending = residual.length > 32 ? '' : residual
      if (stream.some(rung => rung.kind === 'mouse')) scheduleDrain()
    }
    const emitter = internal_eventEmitter
    if (emitter !== undefined) {
      const listen = emitter.prependListener ?? emitter.on
      listen.call(emitter, 'input', onInkInput)
    }
    // A 'data' listener switches stdin into flowing mode, which is what keeps libuv reading
    // fd 0. Publish attach/detach through `mouseInputRef` so Ctrl+G's `suspend` can hand the
    // terminal to the editor child alone (and `resume` put the listener back afterwards).
    let attached = false
    const attach = (): void => {
      if (attached) return
      attached = true
      stdin.on('data', onData)
    }
    const detach = (): void => {
      if (!attached) return
      attached = false
      stdin.off('data', onData)
    }
    mouseInputRef.current = { detach, attach }
    attach()
    return () => {
      detach()
      if (emitter !== undefined) emitter.removeListener('input', onInkInput)
      stream.length = 0
      mouseInputRef.current = undefined
    }
  }, [stdin, internal_eventEmitter])

  useEffect(() => () => {
    // A `!<command>` still running when the screen goes must not outlive it: aborting kills
    // its process group (the settled card is simply never painted).
    abortRunningShells()
    // `/mouse` turned terminal mouse reporting on: whichever path leaves this screen
    // (quit, Ctrl+D, an exit code from the app) hands the terminal its selection back
    // instead of leaving mouse capture behind in the shell.
    if (mouseTracking.current) {
      mouseTracking.current = false
      process.stdout.write(MOUSE_TRACKING_OFF)
    }
  }, [])

  // ---- keys ----------------------------------------------------------------------------------------------------- //
  useInput((chunk, key) => {
    // The draft as of the last callback, not the last render: a paste earlier in this same
    // stdin chunk has already written the store snapshot, and React has not re-rendered yet
    // (review B04). Every read of the draft in a key handler comes from here.
    const draftText = ui.get().input
    const caret = ui.get().cursor
    // The popups this render painted describe the render's draft, caret and selection, and a
    // coalesced stdin chunk arrives before React re-renders: a bracketed paste plus the CR
    // that ends it has already rewritten the snapshot, and an arrow earlier in the same chunk
    // has already moved `popupChoice` — but the closure's `popups` still names the commands
    // and the row of the text from before (review B04, re-audit H05, re-audit R02: `↑` +
    // Enter ran the command the user had just moved off). The popups are therefore derived
    // here for every key, from the live draft and the synchronous selection ref, so Enter
    // dispatches the row the arrow moved to. A moved draft or caret is a new query, so its
    // popup starts at the top row again — the edit already reset the ref to it — and an edit
    // reopens a popup Esc had dismissed.
    const livePopups = composerPopups(
      draftText,
      caret,
      ui.get().popupChoice.menu,
      ui.get().popupChoice.mention,
      draftText === input && caret === cursor
        ? { menu: menuDismissed, mention: mentionDismissed }
        : { menu: false, mention: false },
    )
    const liveForKeys = controller.getSnapshot()
    const overlayPreemptedForKeys = liveForKeys.pendingApproval !== undefined
      || liveForKeys.pendingQuestion !== undefined
    const profileOverlayNow = profileOverlayRef.current
    if (profileOverlayNow !== undefined && !overlayPreemptedForKeys) {
      // The generic profile overlay owns the keyboard while open: Tab/Shift+Tab cycle its
      // tabs, the scroll keys move its body, r reloads and Esc/q/Ctrl+C close it — nothing
      // typed here can leak into the composer or steer a turn. Ctrl+C always closes, before
      // any profile key hook sees the key.
      if (key.ctrl && (chunk === 'c' || chunk === '\u0003')) {
        closeProfileOverlay()
        return
      }
      const scrollWith = (next: (base: number, total: number, viewport: number) => number): void => {
        setProfileOverlay(current => {
          if (current === undefined) return current
          const total = profileOverlayTabLines(current.spec, current.tabIndex, width).length
          const base = clampOverlayScroll(current.scroll, total, overlayViewport)
          const target = next(base, total, overlayViewport)
          return { ...current, scroll: clampOverlayScroll(target, total, overlayViewport) }
        })
      }
      const genericOverlayKey = (rawChunk: string, rawKey: typeof key): void => {
        const rawPlain = !rawKey.ctrl && !rawKey.meta && !rawKey.shift
        if (rawKey.tab && !rawKey.meta && !rawKey.ctrl) {
          setProfileOverlay(current => {
            if (current === undefined) return current
            const count = current.spec.tabs.length
            if (count === 0) return current
            const currentIndex = profileOverlayTabIndex(current.spec, current.tabIndex)
            const delta = rawKey.shift ? -1 : 1
            const nextIndex = ((currentIndex + delta) % count + count) % count
            // A new tab is new content: reading it starts at the top.
            return { ...current, tabIndex: nextIndex, scroll: 0 }
          })
          return
        }
        if (rawKey.escape || (rawChunk === 'q' && rawPlain)) { closeProfileOverlay(); return }
        if (rawChunk === 'r' && rawPlain) {
          const now = profileOverlayRef.current
          if (now !== undefined) void reloadProfileOverlay(now)
          return
        }
        if (rawKey.upArrow || (rawChunk === 'k' && rawPlain)) { scrollWith(base => base - 1); return }
        if (rawKey.downArrow || (rawChunk === 'j' && rawPlain)) { scrollWith(base => base + 1); return }
        if (rawKey.pageUp || (rawChunk === 'u' && rawPlain)) { scrollWith((base, _total, viewport) => base - viewport); return }
        if (rawKey.pageDown || (rawChunk === ' ' && rawPlain) || (rawChunk === 'd' && rawPlain)) {
          scrollWith((base, _total, viewport) => base + viewport)
          return
        }
        if (rawKey.home || (rawChunk === 'g' && rawPlain)) { scrollWith(() => 0); return }
        if (rawKey.end || rawChunk === 'G') {
          scrollWith((_base, total, viewport) => maxOverlayScroll(total, viewport))
          return
        }
      }
      const applyProfileKeyResult = (result: ProfileOverlayKeyResult, generation: number): boolean => {
        if (generation !== profileOverlayGeneration.current || profileOverlayRef.current === undefined) return true
        if (result === null || typeof result !== 'object' || result.handled !== true) return false
        const current = profileOverlayRef.current
        const outcome = applyProfileOverlayKeyResult(current, result, { width, viewportRows: overlayViewport })
        if (outcome === undefined) return false
        if (outcome.kind === 'close') {
          closeProfileOverlay()
          return true
        }
        setProfileOverlay({ spec: outcome.spec, tabIndex: outcome.tabIndex, scroll: outcome.scroll })
        return true
      }
      const profileKeyHandler = profileOverlayNow.spec.onKey
      if (profileKeyHandler !== undefined) {
        const generation = profileOverlayGeneration.current
        const lines = profileOverlayTabLines(profileOverlayNow.spec, profileOverlayNow.tabIndex, width)
        const keyContext = {
          tabIndex: profileOverlayTabIndex(profileOverlayNow.spec, profileOverlayNow.tabIndex),
          scroll: clampOverlayScroll(profileOverlayNow.scroll, lines.length, overlayViewport),
          viewportRows: overlayViewport,
        }
        const normalizedKey = normalizeProfileOverlayKey(chunk, key)
        let result: ProfileOverlayKeyResult | Promise<ProfileOverlayKeyResult>
        try {
          result = profileKeyHandler(normalizedKey, keyContext)
        } catch {
          result = { handled: false }
        }
        if (typeof (result as Promise<ProfileOverlayKeyResult>)?.then === 'function') {
          void Promise.resolve(result).then(next => {
            if (applyProfileKeyResult(next, generation)) return
            if (profileOverlayGeneration.current === generation && profileOverlayRef.current !== undefined) {
              genericOverlayKey(chunk, key)
            }
          }).catch(() => { /* a rejected profile key hook leaves the overlay open */ })
          return
        }
        if (applyProfileKeyResult(result as ProfileOverlayKeyResult, generation)) return
      }
      genericOverlayKey(chunk, key)
      return
    }
    // Shift+Tab cycles the session's permission preset (never Alt+Tab). It is claimed before
    // every other key handler, but a modal owns the keyboard while open and consumes it.
    if (key.tab && key.shift && !key.meta && !key.ctrl && key.eventType !== 'release') {
      const picker = ui.get().picker
      // The /plugins picker owns Shift+Tab for reverse sort cycling; let it reach the picker
      // key handler below instead of consuming it here.
      if (diffOverlay !== undefined || picker?.action !== 'plugins') {
        const live = controller.getSnapshot()
        const panel = ui.getPanel()
        const modalOwnsKeyboard = diffOverlay !== undefined
          || profileOverlay !== undefined || profileOverlayNow !== undefined
          || picker !== undefined
          || ui.get().pendingPickerToken !== null
          || panel === 'picker' || panel === 'search' || panel === 'help'
          || state.pendingApproval !== undefined || live.pendingApproval !== undefined
        if (!modalOwnsKeyboard) cyclePermissionFromKeyboard()
        return
      }
    }
    if (diffOverlay !== undefined && !overlayPreemptedForKeys) {
      // `/diff` owns the keyboard while it is open: the composer, the pickers and the turn
      // all sit behind it, so nothing typed here can leak into the prompt or steer a turn.
      const plain = !key.ctrl && !key.meta && !key.shift
      const scrollTo = (next: number): void => {
        setDiffOverlay(current => current === undefined
          ? current
          : { ...current, scroll: Math.max(0, Math.min(overlayMaxScroll, next)) })
      }
      if (key.tab && !key.shift && !key.meta && !key.ctrl) {
        const nextTab = DIFF_TABS[(DIFF_TABS.indexOf(diffOverlay.tab) + 1) % DIFF_TABS.length] ?? 'all'
        // A new tab is new content: reading it starts at the top.
        setDiffOverlay(current => current === undefined ? current : { ...current, tab: nextTab, scroll: 0 })
        return
      }
      if (chunk === 's' && plain) {
        setDiffOverlay(current => {
          if (current === undefined) return current
          const nextLayout: DiffLayout = current.layout === 'split' ? 'unified' : 'split'
          const nextMax = Math.max(
            0,
            buildDiffOverlayLines(current.data, current.tab, width, nextLayout).length - overlayViewport,
          )
          return {
            ...current,
            layout: nextLayout,
            scroll: Math.max(0, Math.min(nextMax, current.scroll)),
          }
        })
        return
      }
      if (key.escape || (chunk === 'q' && plain) || (key.ctrl && chunk === 'c')) {
        // Closing the overlay hands the screen back to the view underneath; bottom-row
        // hit-testing waits for the frame that paints it (Round-4 T04).
        beginPanelTransition(undefined)
        setDiffOverlay(undefined)
        return
      }
      if (chunk === 'r' && plain) { void openDiffOverlay(diffOverlay.tab, true); return }
      if (key.upArrow || (chunk === 'k' && plain)) { scrollTo(overlayScroll - 1); return }
      if (key.downArrow || (chunk === 'j' && plain)) { scrollTo(overlayScroll + 1); return }
      if (key.pageUp || (chunk === 'u' && plain)) { scrollTo(overlayScroll - overlayViewport); return }
      if (key.pageDown || (chunk === ' ' && plain) || (chunk === 'd' && plain)) { scrollTo(overlayScroll + overlayViewport); return }
      if (key.home || (chunk === 'g' && plain)) { scrollTo(0); return }
      if (key.end || chunk === 'G') { scrollTo(overlayMaxScroll); return }
      return
    }
    // An async picker opener (`/model`, `/effort`, `/preset`, `/permission`, `/resume`) has an
    // RPC in flight (v0.6.6 G01): `ui.get().picker` is still empty, so a key coalesced into
    // the same stdin chunk (`Alt+P`, `↓`, `Enter`) must be consumed here — falling through
    // would hand it to the composer and run an unsent `!shell` draft. Escape or Ctrl+C cancels
    // the pending open so a hung RPC can never trap the user; a painted approval modal still
    // owns its keys.
    if (ui.get().pendingPickerToken !== null && activePicker?.action !== 'approval') {
      if (key.escape || (key.ctrl && chunk === 'c')) cancelPendingPicker()
      return
    }
    const livePickerNow = ui.get().picker
    if (livePickerNow !== undefined && livePickerNow.action !== 'approval') {
      // A non-approval picker is open synchronously (`ui.get().picker`), whether or not this frame
      // painted it yet (v0.6.5 N01): `Ctrl+R` opens the history picker through `setPicker`,
      // which writes the ref in the same tick, so a key coalesced in the same stdin chunk
      // (`Ctrl+R`, `↓`, Enter) arrives while `activePicker` is still `undefined`. Before the
      // frame that paints the open instance agrees with the ref, the key is consumed here —
      // falling through would hand it to the composer and run an unsent `!shell` draft, and
      // acting against a replaced generation would confirm a row nobody sees.
      if (activePicker === undefined || activePicker.action === 'approval' || pickerView === undefined
        || livePickerNow.gen !== activePicker.gen) return
    }
    if (activePicker !== undefined && pickerView !== undefined) {
      // Every non-approval picker resolves its keys against the instance that is open now
      // (`ui.get().picker`), not the copy this frame painted: a coalesced `↓` + Enter in one
      // stdin write must confirm the row the arrow reached (Round-4 T02). A key handled
      // against a frame whose step has already been replaced (an older `gen`) acts on
      // nothing — the new step takes its own fresh action, exactly as an approval needs its
      // own action for a fresh request (Round-4 T01).
      if (activePicker.action !== 'approval') {
        const liveNow = ui.get().picker
        if (liveNow === undefined || liveNow.gen !== activePicker.gen) return
      }
      /** The picker these keys act on: the live instance, or the painted approval modal. */
      const pickerNow: Picker & { gen?: number } = activePicker.action === 'approval'
        ? activePicker
        : (ui.get().picker as PickerInstance)
      if (pickerNow.action === 'approval') {
        // The modal painted one request, and only that request takes these keys: when the
        // request was answered or replaced between this render and this key, navigating,
        // confirming or cancelling now would act on a request the user never chose for
        // (Round-4 T01).
        if (!paintedApprovalLive()) return
        // `v` toggles the full-command inspect view; while it is open the arrows and paging
        // keys scroll the command and Esc returns to the modal (it does not cancel the
        // approval). Enter does nothing there — approving needs a look at the choices, so
        // leave the inspect view first.
        // The inspect view's live state, read synchronously: `v`, Esc and the scroll keys
        // below all write the inspect snapshot in the same tick, so a coalesced chunk
        // (`v`, `End`, `Enter` in one stdin write) cannot have Enter resolve against the
        // frame before `v` toggled and approve the request being inspected (v0.6.4 H01).
        const inspectNow = ui.get().approvalInspect
        const inspectId = approval?.id
        const inspectOpen = inspectId !== undefined && inspectNow.id === inspectId
          && inspectNow.open && approvalPreviewRowsTotal > 0
        if (approvalPreviewRowsTotal > 0 && !key.ctrl && !key.meta && chunk === 'v') {
          // The inspect view repaints the modal's rows, so a press armed on the choice
          // rows ends here instead of confirming whatever lands in the same position
          // (Round-4 T03).
          invalidatePointerPresses()
          setApprovalInspectState({ id: inspectId ?? inspectNow.id, open: !inspectOpen, scroll: 0 })
          return
        }
        if (inspectOpen) {
          const windowRows = Math.max(1, pickerInspectWindow(pickerNow, width, pickerMaxLines ?? Math.max(1, rows - 1)))
          const maxScroll = Math.max(0, approvalPreviewRowsTotal - windowRows)
          // Clamp the stored scroll before applying a delta: a terminal resized larger after
          // `End` leaves the scroll past the new end, and the first `↑` must move at once.
          const currentScroll = Math.min(inspectNow.scroll, maxScroll)
          const scrollTo = (next: number): void => {
            const clamped = Math.max(0, Math.min(maxScroll, next))
            setApprovalInspectState({ id: inspectId ?? inspectNow.id, open: true, scroll: clamped })
          }
          if (key.escape) {
            setApprovalInspectState({ id: inspectId ?? inspectNow.id, open: false, scroll: 0 })
            return
          }
          if (key.upArrow || chunk === 'k') { scrollTo(currentScroll - 1); return }
          if (key.downArrow || chunk === 'j') { scrollTo(currentScroll + 1); return }
          if (key.pageUp) { scrollTo(currentScroll - windowRows); return }
          if (key.pageDown) { scrollTo(currentScroll + windowRows); return }
          if (key.home) { scrollTo(0); return }
          if (key.end) { scrollTo(maxScroll); return }
          // Enter never approves from the inspect view: the arrows scroll the command, and
          // the choice the user sees banded is the one they left behind, not a fresh look.
          // Esc (or `v`) returns to the modal, where Enter answers the selected choice.
          if (key.return) return
          return
        }
      }
      // Short approval/question modals keep background-transcript paging in fullscreen;
      // every other picker uses PgUp/PgDown to move by one painted page of its own list.
      if (fullscreen && (pickerNow.action === 'approval' || pickerNow.action === 'question')) {
        const page = Math.max(1, viewportHeight - 2)
        if (key.pageUp) { setAnchor(current => { const top = current ?? slice.maxTop; return Math.max(0, top - page) }); return }
        if (key.pageDown) {
          setAnchor(current => {
            if (current === null) return null
            const next = current + page
            return next >= slice.maxTop ? null : next
          })
          return
        }
        if (anchor !== null && key.end) { setAnchor(null); return }
        if (anchor !== null && key.home) { setAnchor(0); return }
      }
      const pickerRows = effectiveRows(pickerNow)
      const shown = pickerShown(pickerNow)
      /**
       * The row the picker's actions resolve against, always the synchronous selection: for
       * an approval the ref keyed by the request id, for a list picker the live instance's
       * own `index`. Neither reads the painted `pickerView.index`, so coalesced `↓` + Enter
       * reads the row the arrow just moved to instead of the one the last render painted
       * (re-audit R01, Round-4 T02).
       */
      const livePickerIndex = (): number | undefined => (pickerNow.action === 'approval'
        ? approvalSelection()
        : pickerNow.index)
      /**
       * The row the keys act on, resolved through the filter: a selection the filter hid
       * falls back to the first visible row and a filter that matches nothing resolves to
       * no row at all (Round-5 U01).
       */
      const resolvedPickerIndex = (): number | undefined => visiblePickerIndex(pickerNow, livePickerIndex())
      const move = (step: number): void => {
        if (shown.length === 0) return
        const current = resolvedPickerIndex()
        const pos = current === undefined ? 0 : Math.max(0, shown.indexOf(current))
        const next = shown[(pos + step + shown.length) % shown.length] ?? 0
        if (pickerNow.action === 'approval') selectApprovalRow(next)
        else setPicker({ ...pickerNow, index: next })
      }
      if (key.escape) {
        // Esc cancels exactly the request the modal painted — never whatever request
        // happens to be live at this instant (Round-4 T01).
        if ((pickerNow.action === 'plugins' || pickerNow.action === 'plugin-confirm')
          && pluginsUiRef.current.restartPending) {
          controller.addNotice(PLUGIN_RESTART_REMINDER, 'dim')
        }
        if (pickerNow.action === 'approval') {
          if (pickerNow.approvalId !== undefined) controller.answerApproval('cancelled', pickerNow.approvalId)
        } else if (pickerNow.action === 'question') {
          setPicker(undefined)
          setLiveQuestion(undefined)
          controller.cancelQuestion()
        } else setPicker(undefined)
        return
      }
      if (key.tab && !key.ctrl && !key.meta && key.eventType !== 'release' && pickerNow.action === 'plugins') {
        const list = pluginsListRef.current
        if (list === undefined) return
        const selectedValue = pluginPickerSelectedValue(pickerNow)
        const nextSort = nextPluginSortMode(pluginsUiRef.current.sort, key.shift ? -1 : 1)
        const hint: PluginHint = {
          text: `Sorted by ${pluginSortLabel(nextSort)} (Tab to cycle)`,
          tone: 'dim',
        }
        const nextUi = updatePluginsUi({ sort: nextSort, hint })
        const rows = pluginPickerRows(list, {
          showCore: nextUi.showCore,
          restartPending: nextUi.restartPending,
          sort: nextUi.sort,
        })
        const subtitle = pluginsPickerSubtitle(list, { restartPending: nextUi.restartPending, sort: nextUi.sort })
        const nextPicker: Picker = {
          ...pickerNow, rows, subtitle, hint: hint.text, hintTone: hint.tone, filter: pickerNow.filter,
        }
        const shown = pickerShown(nextPicker)
        const found = selectedValue === undefined
          ? -1
          : shown.find(index => rows[index]?.value === selectedValue) ?? -1
        const index = found >= 0 ? found : shown[0] ?? 0
        setPicker({ ...nextPicker, index })
        return
      }
      if (key.upArrow || (key.ctrl && chunk === 'p')) { move(-1); return }
      if (key.downArrow || (key.ctrl && chunk === 'n')) { move(1); return }
      if ((key.pageUp || key.pageDown) && pickerNow.action !== 'approval' && pickerNow.action !== 'question') {
        if (shown.length === 0) return
        const paintedOptionRows = pickerView === undefined
          ? 0
          : new Set(pickerView.lineRows.filter(index => index >= 0 && shown.includes(index))).size
        const pageStep = paintedOptionRows > 0
          ? paintedOptionRows
          : Math.max(1, Math.min(10, shown.length - 1))
        const current = resolvedPickerIndex()
        const currentPos = current === undefined ? 0 : Math.max(0, shown.indexOf(current))
        const nextPos = key.pageUp
          ? Math.max(0, currentPos - pageStep)
          : Math.min(shown.length - 1, currentPos + pageStep)
        const next = shown[nextPos] ?? current ?? 0
        setPicker({ ...pickerNow, index: next })
        return
      }
      // Only the row the picker actually shows can be chosen. `pickerRows` is the
      // unfiltered list, so indexing it straight off the carried selection chose a hidden
      // row — a session, permission or answer the filter had filtered out — and chose row 0
      // whenever nothing matched (Round-5 U01). Resolution goes through the filter and
      // names no row at all when nothing is visible.
      const selectedIndex = resolvedPickerIndex()
      const selectedRow = selectedIndex === undefined ? undefined : pickerRows[selectedIndex]
      // Ctrl+D on a session row asks to delete it (never a plain `d`: the picker is
      // filterable, so letters type into the query). Only an advertised session/delete
      // opens the confirmation, and the active session itself is refused up front.
      if (pickerNow.action === 'session' && key.ctrl && chunk === 'd') {
        if (selectedRow === undefined) return
        if (selectedRow.value === state.sessionId) {
          showFlash('Cannot delete the active session', 3)
          return
        }
        if (!controller.getSnapshot().bridgeMethods.includes(BRIDGE_METHODS.sessionDelete)) return
        openDeleteConfirm({ sessionId: selectedRow.value, title: sessionTitleFromRow(selectedRow) })
        return
      }
      // The live flow decides whether this is a multi-select question: a coalesced chunk
      // that just advanced to the next question must read the question it advanced to,
      // not the one the frame painted (Round-5 U17).
      const liveFlowNow = ui.get().question
      if (pickerNow.action === 'question' && liveFlowNow?.pending.questions[liveFlowNow.index]?.multiSelect === true) {
        if (key.return || chunk === ' ') {
          if (selectedRow !== undefined) void choosePicker(pickerNow, selectedRow)
          return
        }
      }
      if (key.return) {
        if (selectedRow !== undefined) void choosePicker(pickerNow, selectedRow)
        return
      }
      if (pickerNow.filterable) {
        if (key.backspace || key.delete) {
          setPicker(pickerWithFilter(pickerNow, [...pickerNow.filter].slice(0, -1).join('')))
          return
        }
        if (!key.ctrl && !key.meta && !key.escape && !key.return && !key.tab && chunk.length > 0) {
          setPicker(pickerWithFilter(pickerNow, pickerNow.filter + chunk))
          return
        }
      }
      return
    }
    // Help and search own the keyboard from the synchronous panel mirror, not the painted
    // `helpOpen`/`searchOpen` state: `?` and `Ctrl+F` record their panel in `ui.getPanel()` in
    // the same tick, so a coalesced chunk (`Ctrl+F`, `↓`, `Enter` — or `?`, `Enter`) is
    // handled by the panel it opened instead of falling through to the composer, where it
    // would run a `!shell` command or submit the draft (v0.6.4 H02).
    const panelNow = ui.getPanel()
    if (panelNow === 'help') {
      if (key.upArrow || (key.ctrl && chunk === 'p')) { setHelpPage(page => Math.max(0, page - 1)); return }
      if (key.downArrow || (key.ctrl && chunk === 'n')) { setHelpPage(page => Math.min(helpGrid.pages - 1, page + 1)); return }
      if (key.escape || key.return || chunk === '?') {
        // Closing resets the mirror synchronously, so the very next key in this chunk is
        // handled by the composer the frame is about to paint.
        beginPanelTransition(undefined)
        setHelpOpen(false)
        return
      }
      return
    }
    if (panelNow === 'search') {
      // Search mode owns the keyboard until Esc (or Ctrl+F again) closes it: typing edits
      // the query, Enter / Ctrl+N / ↓ step forward and Ctrl+P / ↑ back. The query and active
      // match come from `ui.get().search`, so coalesced typing and stepping see each other.
      if (key.escape || (key.ctrl && chunk === 'f')) {
        beginPanelTransition(undefined)
        ui.set(prev => ({ ...prev, search: { ...prev.search, open: false, query: '', index: 0 } }))
        return
      }
      if (key.return || (key.ctrl && chunk === 'n') || key.downArrow) { stepSearch(1); return }
      if ((key.ctrl && chunk === 'p') || key.upArrow) { stepSearch(-1); return }
      if (key.backspace || key.delete) {
        const query = ui.get().search.query
        updateSearch(deleteBackward(query, query.length).value)
        return
      }
      if (!key.ctrl && !key.meta && !key.tab && chunk.length > 0 && !/[\r\n]/.test(chunk)) {
        updateSearch(ui.get().search.query + chunk)
        return
      }
      return
    }
    // Clipboard image attach: Ctrl+V / Alt+V (never inside a picker, modal, overlay, help or
    // search view — those returned above).
    if ((key.ctrl || key.meta) && chunk.toLowerCase() === 'v') {
      triggerClipboardImage()
      return
    }
    if (fullscreen && key.meta && (key.upArrow || key.downArrow)) { jumpTurn(key.upArrow ? -1 : 1); return }
    if (key.escape && !key.ctrl) {
      clearHint()
      // Esc over the `@` popup only closes the popup: the prompt being written (and any
      // running turn) is left alone. Typing anything reopens it.
      if (livePopups.mentionToken !== undefined) { setMentionDismissed(true); return }
      // A local `!<command>` claims Esc first: the shell is ours, the main turn is not
      // stopped and the profile never sees the key.
      if (abortRunningShells()) { showFlash('Shell command cancelled', 2); return }
      void (async () => {
        // The profile may consume Esc for its own work (Flare cancels a running `/btw`
        // and leaves the main turn alone): an object result means consumed, even `{}`,
        // so it never falls through to stopping the turn or clearing the input.
        const escaped = await profile?.onEscape?.(state, controller)
        if (escaped !== undefined) {
          if (escaped.flash !== undefined) showFlash(escaped.flash, 2)
          return
        }
        if (busy) {
          lastEsc.current = undefined
          // A profile may consume Esc by interrupting only its active tool while keeping
          // its workspace alive (a profile's staged Esc). Only a fall-through stops the turn:
          // the profile gets the first chance, then a second Esc or an idle-tool turn
          // cancels the whole turn as before.
          let interrupted: EscapeResult | undefined
          try {
            interrupted = await profile?.interruptActiveTool?.(state, controller)
          } catch {
            interrupted = undefined
          }
          if (interrupted !== undefined) {
            if (interrupted.flash !== undefined) showFlash(interrupted.flash, 2)
            return
          }
          notifyTrackerRef.current?.cancelTurn()
          void controller.cancel()
          return
        }
        if (ui.get().input.length > 0) {
          lastEsc.current = undefined
          clearDraftWithUndo()
          return
        }
        // Idle with a parked queue (a turn that failed or was interrupted never drains it):
        // the first Esc drops the queue instead of arming the double-Esc rewind.
        if (!busy && ui.get().input.length === 0 && (state.queuedPrompts?.length ?? 0) > 0) {
          lastEsc.current = undefined
          controller.clearQueuedPrompts()
          showFlash('Cleared queued prompts', 2)
          return
        }
        // Idle with an empty prompt: a second Esc inside the window opens the rewind
        // picker. The first one only asks for it, so a single Esc never rewinds by accident.
        // Two ESCs sent within the terminal's escape timeout arrive as one event
        // (`\x1b\x1b` parses as meta+escape) — that is the double Esc just as much.
        const now = Date.now()
        if (key.meta || (lastEsc.current !== undefined && now - lastEsc.current <= DOUBLE_ESC_MS)) {
          lastEsc.current = undefined
          openRewindPicker()
          return
        }
        lastEsc.current = now
        showFlash('Press Esc again to rewind', 1)
      })()
      return
    }
    if (key.ctrl && chunk === 'c') {
      void (async () => {
        // Same contract as Esc: a consumed key never falls through to stopping the turn
        // or quitting the TUI. A running local shell is cancelled before either.
        if (abortRunningShells()) { showFlash('Shell command cancelled', 2); return }
        const escaped = await profile?.onEscape?.(state, controller)
        if (escaped !== undefined) {
          if (escaped.flash !== undefined) showFlash(escaped.flash, 2)
          return
        }
        if (busy) { notifyTrackerRef.current?.cancelTurn(); void controller.cancel(); return }
        if (ui.get().input.length > 0) {
          clearDraftWithUndo()
          return
        }
        quit()
      })()
      return
    }
    if (key.ctrl && chunk === 'd') {
      if (draftText.length > 0) {
        // `deleteForward` removes one whole code point and snaps off a surrogate boundary,
        // so Ctrl+D on `😀b` deletes the emoji instead of leaving a lone surrogate behind.
        // A folded paste is one unit here too.
        edit((value, position) =>
          deleteForwardWithComposerPills(value, position, pasteStore.current, imageStore.current))
        return
      }
      quit()
      return
    }
    if (key.ctrl && chunk === 'l') { setTick(value => value + 1); return }
    if (key.ctrl && chunk === 'g') { openExternalEditor(); return }
    if (key.ctrl && chunk === 'o') {
      setToolOpen(new Map())
      setReasoningOpen(new Map())
      setTurnOpen(new Map())
      // Toggle from the synchronous snapshot so two Ctrl+O chords in one stdin write flip
      // twice instead of reading the same painted `expanded` value twice (v0.6.4 L01).
      const next = !ui.get().prefs.expanded
      setExpanded(next)
      showFlash(next ? 'Showing every command and its output · ctrl+o to fold' : 'Commands folded · ctrl+o to show them')
      return
    }
    if (key.ctrl && chunk === 't') {
      // Ctrl-T toggles thinking expansion: folded `▸ Thought (N lines) · Ctrl-T to expand`
      // and expanded `▾ Thought (N lines)` on the main thread, and a running Flare worker's
      // fixed-height thinking preview between its 1-row and 5-row windows. The expanded flag
      // starts from the mode in force, so a per-block click override is cleared by the flip.
      const next: ThinkingMode = ui.get().prefs.thinking === 'full' ? 'titles' : 'full'
      controller.setThinking(next)
      persistPrefs({ thinking: next })
      setReasoningOpen(new Map())
      showFlash(next === 'full' ? 'Thoughts expanded · ctrl+t to fold' : 'Thoughts folded · ctrl+t to expand', 2)
      return
    }
    if (key.ctrl && chunk === 'r') { openHistoryPicker(); return }
    if (fullscreen && key.ctrl && chunk === 'f') {
      // The search bar takes the bottom rows over: any press armed on the view it replaces
      // ends in this same tick, and bottom-row hits stay off until the search bar's own
      // frame paints (Round-4 T03, T04). The live query starts empty in this same tick so
      // keys coalesced behind the opening chord edit the new search (H02).
      beginPanelTransition('search')
      ui.set(prev => ({ ...prev, search: { open: true, query: '', index: 0 } }))
      return
    }
    if (key.meta && chunk === 'p') { void openModelPicker(); return }
    if (chunk === '?' && draftText.length === 0 && !key.ctrl && !key.meta) {
      beginPanelTransition('help')
      setHelpOpen(true); setHelpPage(0); return
    }

    if (livePopups.mentionToken !== undefined && livePopups.mentionMatches.length > 0) {
      const count = livePopups.mentionMatches.length
      if (key.upArrow || (key.ctrl && chunk === 'p')) { selectPopupRow('mention', (livePopups.mentionSelection - 1 + count) % count); return }
      if (key.downArrow || (key.ctrl && chunk === 'n')) { selectPopupRow('mention', (livePopups.mentionSelection + 1) % count); return }
      if ((key.tab && !key.shift && !key.meta && !key.ctrl) || (key.return && !key.ctrl && !key.meta)) {
        const candidate = livePopups.mentionMatches[livePopups.mentionSelection]
        if (candidate !== undefined) acceptMention(candidate)
        return
      }
    }

    if (livePopups.menu.length > 0) {
      const count = livePopups.menu.length
      if (key.upArrow || (key.ctrl && chunk === 'p')) { selectPopupRow('menu', (livePopups.menuSelection - 1 + count) % count); return }
      if (key.downArrow || (key.ctrl && chunk === 'n')) { selectPopupRow('menu', (livePopups.menuSelection + 1) % count); return }
      if (key.tab && !key.shift && !key.meta && !key.ctrl) {
        const match = livePopups.menu[livePopups.menuSelection]
        if (match !== undefined) {
          setDraft(dynamicCommandNames.has(match.name) ? `${match.name} ` : match.name)
          setMenuDismissed(true)
        }
        return
      }
      if (key.escape) { setMenuDismissed(true); return }
      if (key.return && !key.ctrl && !key.meta) {
        const match = livePopups.menu[livePopups.menuSelection]
        if (match !== undefined) submitText(match.name)
        return
      }
    }

    // Tab while a turn runs queues the draft as the NEXT prompt (Enter still steers the
    // running one): the queue strip above the input shows it, and its head is submitted
    // automatically once the turn completes. Read the controller as of this key, not the
    // painted busy flag (v0.6.5 N13): a submit coalesced into the same chunk already has a
    // turn running, so Tab must queue against that live turn instead of editing the draft.
    if (key.tab && !key.shift && !key.ctrl && !key.meta && draftText.trim().length > 0) {
      const liveSnapshot = controller.getSnapshot()
      const liveQueueBusy = liveSnapshot.connecting !== true
        && (liveSnapshot.inFlight === true || liveSnapshot.status === 'running')
      if (liveQueueBusy) {
        // A folded paste queues its verbatim text: the pill is only what the prompt shows.
        const expanded = expandPastePills(draftText, pasteStore.current)
        const queuedImages = promptImagesInDraft(expanded, imageStore.current)
        const clean = stripImagePills(expanded, imageStore.current).trim()
        if (clean.length === 0 && queuedImages.length === 0) return
        if (clean.startsWith('/') || clean.startsWith('!')) {
          // A slash command or a local shell command runs right now with Enter: queueing it
          // would hold a command back until the turn ends, or run a shell command later than
          // the user asked. Refuse and leave the draft as it is.
          showFlash('Commands run immediately with Enter', 2)
          return
        }
        if (controller.enqueuePrompt(clean, queuedImages.length > 0 ? queuedImages : undefined)) {
          if (clean.length > 0) remember(clean)
          clearPasteStore()
          clearImageStore()
          setDraft('', 0)
          nextImageId.current = 1
          setMenuDismissed(false)
          setMentionDismissed(false)
          updateHistoryIndex(null)
          setAnchor(null)
          lastEsc.current = undefined
          clearHint()
          showFlash(`Queued (${(liveSnapshot.queuedPrompts?.length ?? 0) + 1}) · ↑ to edit`, 2)
        }
        return
      }
    }

    if (fullscreen) {
      const page = Math.max(1, viewportHeight - 2)
      if (key.pageUp) { setAnchor(current => { const top = current ?? slice.maxTop; return Math.max(0, top - page) }); return }
      if (key.pageDown) {
        setAnchor(current => {
          if (current === null) return null
          const next = current + page
          return next >= slice.maxTop ? null : next
        })
        return
      }
      if (anchor !== null && key.end) { setAnchor(null); return }
      if (anchor !== null && key.home) { setAnchor(0); return }
    }

    if ((key.upArrow || key.downArrow) && livePopups.menu.length === 0) {
      // A multi-line draft moves between its own lines first: prompt history is reached
      // only from the first line (↑) or the last (↓), the way an editor's history works.
      const moved = key.upArrow ? moveCursorUp(draftText, caret) : moveCursorDown(draftText, caret)
      if (moved !== undefined) {
        setDraft(draftText, moved)
        setMenuDismissed(false)
        setMentionDismissed(false)
        return
      }
      // The history cursor as of this key, not the last render: `↑` and `↓` inside one stdin
      // chunk both write it synchronously (v0.6.5 N02), so `↑` + `↓` + Enter restores the
      // draft instead of submitting the history entry the up-arrow just recalled.
      const currentHistoryIndex = ui.get().historyIndex
      // ↑ on an empty prompt pops the newest queued follow-up back into the composer for
      // editing: the queue is a staging area, not a locked list. Once it is empty, ↑ walks
      // prompt history as before. The queue is read from the live controller snapshot, not
      // the painted state (v0.6.6 G02): a coalesced `Tab` + `↑` + `Enter` in one stdin write
      // has just enqueued the prompt, so the render's `queuedPrompts` is still empty —
      // reading it walked prompt history instead and re-ran a historical `!shell`.
      const liveQueuedNow = controller.getSnapshot().queuedPrompts ?? []
      if (key.upArrow && draftText.length === 0 && currentHistoryIndex === null && livePopups.mentionToken === undefined
        && liveQueuedNow.length > 0) {
        const popEntry = (controller as Partial<SessionController>).popQueuedPromptEntry
        const entry = typeof popEntry === 'function' ? popEntry.call(controller) : undefined
        const queued = typeof popEntry === 'function' ? entry?.text : controller.popQueuedPrompt()
        if (queued !== undefined) {
          const remaining = controller.getSnapshot().queuedPrompts?.length ?? 0
          draft.current = ''
          clearPasteStore()
          clearImageStore()
          if (entry?.images !== undefined && entry.images.length > 0) {
            const restored = new Map<number, InlineImage>()
            const tokens: string[] = []
            entry.images.forEach((image, index) => {
              const id = image.id !== undefined && isPasteId(image.id) ? image.id : index + 1
              if (restored.has(id)) return
              restored.set(id, image)
              tokens.push(formatImagePill(id))
              if (id >= nextImageId.current) nextImageId.current = nextPasteIdAfter(id)
            })
            imageStore.current = restored
            setDraft(queued.length > 0 ? `${queued} ${tokens.join(' ')}` : tokens.join(' '))
          } else {
            setDraft(queued)
          }
          updateHistoryIndex(null)
          setMenuDismissed(false)
          setMentionDismissed(false)
          lastEsc.current = undefined
          clearHint()
          showFlash(remaining > 0 ? `Editing queued prompt (${remaining} more queued)` : 'Editing queued prompt', 2)
          return
        }
      }
      if (history.length === 0) return
      if (key.upArrow) {
        if (currentHistoryIndex === null) {
          // Entering history: stash the draft's folded pastes and hand the store's place to
          // plain history text. A history entry can mention a literal `[Pasted #1 · 7 lines]`
          // that merely looks like a live pill — with the store empty, submit and Ctrl+G
          // expand nothing, so the entry is restored/submitted verbatim.
          draft.current = draftText
          draftPills.current = new Map(pasteStore.current)
          draftImages.current = new Map(imageStore.current)
          pasteStore.current = new Map()
          imageStore.current = new Map()
          const entry = history[history.length - 1] ?? ''
          bumpPasteIdPast(entry)
          bumpImageIdPast(entry)
          updateHistoryIndex(history.length - 1)
          setDraft(entry)
        } else {
          const next = Math.max(0, currentHistoryIndex - 1)
          const entry = history[next] ?? ''
          bumpPasteIdPast(entry)
          bumpImageIdPast(entry)
          updateHistoryIndex(next)
          setDraft(entry)
        }
      } else if (currentHistoryIndex !== null) {
        const next = currentHistoryIndex + 1
        if (next >= history.length) {
          // Back down to the draft: its folded pastes return with its text, so the pills
          // still in the composer expand to the pasted blocks they stood for.
          updateHistoryIndex(null)
          pasteStore.current = draftPills.current ?? new Map()
          imageStore.current = new Map(draftImages.current ?? new Map())
          draftPills.current = undefined
          draftImages.current = undefined
          setDraft(draft.current)
        } else {
          const entry = history[next] ?? ''
          bumpPasteIdPast(entry)
          bumpImageIdPast(entry)
          updateHistoryIndex(next)
          setDraft(entry)
        }
      }
      return
    }

    if (key.ctrl && chunk === 'z') {
      const snapshot = undoStack.current.undo()
      if (snapshot === undefined) {
        showFlash('Nothing to undo', 1)
        return
      }
      clearHint()
      if (ui.get().historyIndex !== null) {
        pasteStore.current = draftPills.current ?? pasteStore.current
        imageStore.current = new Map(draftImages.current ?? imageStore.current)
        draftPills.current = undefined
        draftImages.current = undefined
        updateHistoryIndex(null)
      }
      applyDraftSnapshot(snapshot)
      prunePasteStore(snapshot.value)
      pruneImageStore(snapshot.value)
      draftPills.current = undefined
      draftImages.current = undefined
      setMenuDismissed(false)
      setMentionDismissed(false)
      lastEsc.current = undefined
      return
    }
    // Word jumps: Alt+←/Ctrl+← and Alt+B back, Alt+→/Ctrl+→ and Alt+F forward. Alt+D
    // deletes the next word (Emacs kill-word). Ink parses CSI 1;3D / 1;5D (and C) into
    // leftArrow/rightArrow with meta/ctrl set, so both encodings arrive through these flags.
    if (key.leftArrow && (key.meta || key.ctrl)) {
      setDraft(draftText, moveWordBackwardWithImagePills(draftText, caret, imageStore.current))
      return
    }
    if (key.rightArrow && (key.meta || key.ctrl)) {
      setDraft(draftText, moveWordForwardWithImagePills(draftText, caret, imageStore.current))
      return
    }
    if (key.meta && !key.ctrl) {
      const lower = chunk.toLowerCase()
      if (lower === 'b') { setDraft(draftText, moveWordBackwardWithImagePills(draftText, caret, imageStore.current)); return }
      if (lower === 'f') { setDraft(draftText, moveWordForwardWithImagePills(draftText, caret, imageStore.current)); return }
      if (lower === 'd') { edit((value, position) => deleteWordForward(value, position)); return }
      if (lower === 's') {
        const result = stashOrSwapDraft(stashedDraft.current, draftSnapshot())
        if (result.action === 'empty') {
          showFlash('No stashed draft', 2)
          return
        }
        stashedDraft.current = result.stash
        undoStack.current.breakCoalescing()
        clearHint()
        if (ui.get().historyIndex !== null) {
          pasteStore.current = draftPills.current ?? pasteStore.current
          imageStore.current = new Map(draftImages.current ?? imageStore.current)
          updateHistoryIndex(null)
        }
        draftPills.current = undefined
        draftImages.current = undefined
        applyDraftSnapshot(result.draft)
        prunePasteStore(result.draft.value)
        pruneImageStore(result.draft.value)
        setMenuDismissed(false)
        setMentionDismissed(false)
        lastEsc.current = undefined
        showFlash(
          result.action === 'stashed' ? 'Draft stashed (Alt+S to restore)'
            : result.action === 'swapped' ? 'Drafts swapped (Alt+S to swap back)'
              : 'Draft restored',
          2,
        )
        return
      }
    }
    if (key.ctrl && chunk === 'a') { setDraft(draftText, lineStart(draftText, caret)); return }
    if (key.ctrl && chunk === 'e') { setDraft(draftText, lineEnd(draftText, caret)); return }
    if (key.home) { setDraft(draftText, lineStart(draftText, caret)); return }
    if (key.end) { setDraft(draftText, lineEnd(draftText, caret)); return }
    // Arrow keys step a whole code point: an emoji is two UTF-16 units, and landing between
    // them would leave a lone surrogate in the draft as soon as anything is deleted.
    if (key.leftArrow) { setDraft(draftText, prevCursorWithImagePills(draftText, caret, imageStore.current)); return }
    if (key.rightArrow) { setDraft(draftText, nextCursorWithImagePills(draftText, caret, imageStore.current)); return }
    if (key.ctrl && chunk === 'k') {
      edit((value, position) => killToEndOfLine(value, position))
      return
    }
    if (key.ctrl && chunk === 'u') { edit((value, position) => ({ value: value.slice(position), position: 0 })); return }
    if (key.ctrl && chunk === 'w') {
      edit((value, position) => deleteWordBackward(value, position))
      return
    }
    if (key.backspace) {
      // A folded paste or image pill is deleted as one unit: backspace anywhere in or
      // after the pill takes the whole token, never half of it.
      edit((value, position) =>
        deleteBackwardWithComposerPills(value, position, pasteStore.current, imageStore.current))
      return
    }
    if (key.delete) {
      edit((value, position) =>
        deleteForwardWithComposerPills(value, position, pasteStore.current, imageStore.current))
      return
    }
    if (key.return) {
      if (key.ctrl || key.meta) {
        edit((value, position) => ({ value: `${value.slice(0, position)}\n${value.slice(position)}`, position: position + 1 }))
        return
      }
      if (draftText.slice(0, caret).endsWith('\\')) {
        edit((value, position) => ({ value: `${value.slice(0, position - 1)}\n${value.slice(position)}`, position }))
        return
      }
      submitText(draftText)
      return
    }
    if (!key.ctrl && !key.meta && !key.escape && !key.tab && /[\r\n]/.test(chunk)) {
      // A leading CR is an Enter (possibly followed by buffered text); keep submitting it.
      if (chunk.startsWith('\r')) {
        const [head, ...rest] = chunk.split('\r')
        submitText(`${draftText.slice(0, caret)}${head ?? ''}${draftText.slice(caret)}`)
        const remainder = rest.join('\r').replace(/^\n/, '')
        if (remainder.length > 0) setDraft(remainder)
        return
      }
      // Text containing CR/LF without a leading Enter is a paste (e.g. a terminal without bracketed paste):
      // insert it whole rather than treating its first newline as submit — and fold it the
      // same way a bracketed paste is folded.
      insertPastedText(stripLateReply(normalizePaste(chunk)))
      return
    }
    if (!key.ctrl && !key.meta && !key.escape && !key.tab && !key.return && !key.backspace && !key.delete
      && !key.upArrow && !key.downArrow && !key.leftArrow && !key.rightArrow && chunk.length > 0) {
      // A slow terminal answering the startup OSC 11/DA1 probe can deliver its reply after
      // the probe window closed: that is not typing, so drop it instead of the draft. The
      // grace window keeps real typing that merely looks like a reply (grep "[?1c" …).
      const cleaned = stripLateReply(chunk)
      // `\x07` is Ctrl+G: when the terminal coalesces it into one typed chunk with
      // typeahead (`ab\x07cd`), Ink cannot split it into a key event. Neither half may be
      // lost — the raw BEL must never land in the draft, and the Ctrl+G trigger must not be
      // dropped either. The surrounding text becomes ordinary typing and the editor opens
      // on the draft that results, so `abcd` is preserved and the editor sees it.
      if (cleaned.includes('\x07')) {
        const typeText = cleaned.replace(/\x07/g, '')
        const draft = typeText.length === 0
          ? draftText
          : edit((value, position) => ({
              value: value.slice(0, position) + typeText + value.slice(position),
              position: position + typeText.length,
            }), 'typing', typeText)
        openExternalEditor(draft)
        return
      }
      if (cleaned.length === 0) return
      edit(
        (value, position) => ({ value: value.slice(0, position) + cleaned + value.slice(position), position: position + cleaned.length }),
        'typing',
        cleaned,
      )
    }
  }, { isActive: true })

  // Bracketed paste: Ink enables it for this hook and delivers the whole pasted string here, including
  // newlines, so it can never be mistaken for Enter/useInput chunks. Pasted text is the user's
  // own clipboard, never a terminal reply, so `stripLateReply` is deliberately NOT applied
  // here: pasting a literal `11;rgb:0/0/0` (or a DA1 fragment) lands verbatim in the draft.
  usePaste((text) => {
    const pasted = normalizePaste(text)
    if (pasted.length === 0 || ui.getPanel() === 'help' || diffOverlay !== undefined) return
    // The generic profile overlay owns paste while open. A profile that declares `onPaste`
    // may consume it (e.g. an inline input bar); overlays without the hook keep ignoring
    // paste as before. Results are fenced by the overlay-open generation.
    const liveOverlay = profileOverlayRef.current
    if (profileOverlay !== undefined || liveOverlay !== undefined) {
      if (liveOverlay === undefined) return
      const liveState = controller.getSnapshot()
      if (liveState.pendingApproval !== undefined || liveState.pendingQuestion !== undefined) return
      const pasteHandler = liveOverlay.spec.onPaste
      if (pasteHandler === undefined) return
      const generation = profileOverlayGeneration.current
      const lines = profileOverlayTabLines(liveOverlay.spec, liveOverlay.tabIndex, width)
      const pasteContext = {
        tabIndex: profileOverlayTabIndex(liveOverlay.spec, liveOverlay.tabIndex),
        scroll: clampOverlayScroll(liveOverlay.scroll, lines.length, overlayViewport),
        viewportRows: overlayViewport,
      }
      const applyPasteResult = (result: ProfileOverlayKeyResult): void => {
        if (generation !== profileOverlayGeneration.current || profileOverlayRef.current === undefined) return
        if (result === null || typeof result !== 'object' || result.handled !== true) return
        const current = profileOverlayRef.current
        const outcome = applyProfileOverlayKeyResult(current, result, {
          width,
          viewportRows: overlayViewport,
        })
        if (outcome === undefined) return
        if (outcome.kind === 'close') closeProfileOverlay()
        else setProfileOverlay({ spec: outcome.spec, tabIndex: outcome.tabIndex, scroll: outcome.scroll })
      }
      let result: ProfileOverlayKeyResult | Promise<ProfileOverlayKeyResult>
      try {
        result = pasteHandler(pasted, pasteContext)
      } catch {
        return
      }
      if (typeof (result as Promise<ProfileOverlayKeyResult>)?.then === 'function') {
        void Promise.resolve(result).then(applyPasteResult).catch(() => {})
        return
      }
      applyPasteResult(result as ProfileOverlayKeyResult)
      return
    }
    // The panel that owns the bottom rows is the one recorded synchronously (`ui.getPanel()`),
    // not the one this frame painted: a coalesced `?` + paste in one chunk must not edit the
    // composer beneath the help grid (v0.6.5 N01, the same synchronous seam as H02).
    if (pasted.length === 0 || ui.getPanel() === 'help'
      || diffOverlay !== undefined || profileOverlay !== undefined || profileOverlayRef.current !== undefined) return
    // An async picker opener has an RPC in flight (v0.6.6 G01): until it resolves the paste
    // belongs to neither a picker nor the composer, so it is consumed rather than folded into
    // an unsent draft or an unsent `!shell` (a painted approval modal still takes its keys).
    if (ui.get().pendingPickerToken !== null && activePicker?.action !== 'approval') return
    const live = ui.get().picker
    if (live !== undefined) {
      // A non-approval picker is open synchronously (`ui.get().picker`), whether or not this frame
      // painted it yet (v0.6.5 N01): `Ctrl+R` + bracketed paste + Enter in one stdin write
      // must never paste into an unsent `!shell` draft. Until the painted frame agrees with
      // the ref's generation the paste is consumed; once it does, a filterable picker takes
      // the text as its filter and a paste for a replaced step is dropped (Round-4 T02).
      if (live.action === 'approval') return
      if (activePicker === undefined || pickerView === undefined || live.gen !== activePicker.gen) return
      if (live.filterable) {
        const filterText = pasted.replace(/\s+/g, ' ')
        setPicker(pickerWithFilter(live, live.filter + filterText))
      }
      return
    }
    if (activePicker !== undefined && pickerView !== undefined) {
      // A painted picker whose live instance was already closed: the paste belongs to neither.
      return
    }
    if (ui.getPanel() === 'search') {
      // A paste joins the query on one line, the same way a picker's filter takes it.
      updateSearch(ui.get().search.query + pasted.replace(/\s+/g, ' '))
      return
    }
    insertPastedText(pasted)
  })

  // ---- `/diff` overlay rows (review 3C, re-audit M05) ----------------------------------------
  // The overlay replaces the whole screen in fullscreen — exactly `rows` lines (one header,
  // `rows - 2` diff rows padded with blanks when the diff is shorter, one footer), so the
  // 1-row invariant and the exact-height contract both hold — and paints a bounded slice of
  // the same three parts in the inline live region. Its rows are painted inside the single
  // tree below rather than behind an early return: returning a different tree unmounted the
  // inline `<Static>` host, and closing the overlay then remounted it, so Ink printed every
  // settled row again.
  let overlayRender: RenderedLine[] | undefined
  const overlayPreempted = state.pendingApproval !== undefined || state.pendingQuestion !== undefined
  if (!overlayPreempted && profileOverlay !== undefined) {
    const body = profileOverlayLines.slice(profileOverlayScroll, profileOverlayScroll + overlayViewport)
    const padding: RenderedLine[] = fullscreen
      ? Array.from({ length: Math.max(0, overlayViewport - body.length) }, () => ({ spans: [] }))
      : []
    overlayRender = safeRows([
      profileOverlayHeader(profileOverlay.spec, profileOverlay.tabIndex, width),
      ...body,
      ...padding,
      profileOverlayFooter(
        profileOverlayScroll, profileOverlayLines.length, overlayViewport, width,
        profileOverlay.spec.reload !== undefined,
        profileOverlay.spec.footerHints ?? [],
      ),
    ], width)
  } else if (!overlayPreempted && diffOverlay !== undefined) {
    const body = overlayLines.slice(overlayScroll, overlayScroll + overlayViewport)
    const padding: RenderedLine[] = fullscreen
      ? Array.from({ length: Math.max(0, overlayViewport - body.length) }, () => ({ spans: [] }))
      : []
    overlayRender = safeRows([
      diffOverlayHeader(diffOverlay.data, diffOverlay.tab, width, diffOverlay.layout),
      ...body,
      ...padding,
      diffOverlayFooter(overlayScroll, overlayLines.length, overlayViewport, width, diffOverlay.layout),
    ], width)
  }

  // Selection first (so a drag-copy never carries rail glyphs or a search highlight),
  // then the search highlights, then the rail appended into the reserved columns. The
  // content rows are sanitized at the content width BEFORE `applyRail`: they are the stable
  // objects the render cache hands back, so `sanitizedRowCache` answers each one from its
  // WeakMap instead of re-sanitizing a fresh rail row on every frame. `applyRail` appends
  // the static 2-cell rail cell (and pads with plain spaces) to those already-safe rows, so
  // its output is final: one terminal-safe screen row each, never wider than the terminal,
  // and nothing upstream can break the 1-row invariant (v0.5.6 Phase 2).
  const shapedLines = selection === undefined ? visibleLines : applySelection(visibleLines, selection)
  const highlightedLines = searchMatches.length > 0
    ? highlightMatches(shapedLines, searchMatches, searchIndex, slice.above)
    : shapedLines
  const displayedLines = rail === undefined
    ? safeRows(highlightedLines, width)
    : applyRail(safeRows(highlightedLines, contentWidth), rail, contentWidth)
  // ---- inline `<Static>` feed (review S11) ---------------------------------------------------
  // `<Static>` prints each row once and keeps its own printed-row index, so the list it is
  // given must only ever grow. Rows already printed stay exactly as printed — rewrapping them
  // on a resize is what re-emitted a settled answer — and only rows for transcript items that
  // settled since are appended.
  let staticRows: RenderedLine[] = []
  // While the connecting shell is up (v0.6.2 Pass 2 P4) the transcript is still provisional —
  // the banner hydrates in place when `connect()` resolves — so nothing may be committed to
  // `<Static>` yet: Ink prints a `<Static>` row once and can never take it back. The connecting
  // indicator lives in the mutable live region (the footer) until the real banner settles.
  const connectingShell = state.connecting === true
  if (!fullscreen) {
    // The same boundary `buildLogLinesSplit` used: the first item whose rows can still change.
    const liveItem = mutableTailStart(state, profile)
    const feed = staticFeed.current
    const prefixSame = feed.sessionId === state.sessionId
      && feed.refs.length <= state.items.length
      && feed.refs.every((item, index) => state.items[index] === item)
    if (!prefixSame) {
      // A different session, a replayed transcript or a replaced item: start a fresh feed and
      // let `<Static>` remount with a new key, so its printed-row index starts at zero again.
      staticFeed.current = {
        sessionId: state.sessionId, width: contentWidth, layoutKey: '', thinking: state.thinking, expanded,
        reasoningFolds: reasoningOpen, toolFolds: toolOpen, turnFolds: turnOpen,
        items: 0, prefixRows: 0, refs: [], rows: [], generation: feed.generation + 1,
      }
    }
    const current = staticFeed.current
    // The layout the committed rows are currently laid out through: a width change OR a
    // rail/banner/density change invalidates the cached `prefixRows` just as a resize does.
    const layoutKey = `${contentWidth}:${turnRail.id}:${bannerStyle}:${density}:${timestamps ? 'ts' : 'nots'}`
    // Reasoning mode, the expanded flag and any fold map change how tall an already-printed
    // item renders, so they invalidate the cached `prefixRows` too (v0.6.3 review M01).
    const layoutSame = current.layoutKey === layoutKey
      && current.thinking === state.thinking
      && current.expanded === expanded
      && current.reasoningFolds === reasoningOpen
      && current.toolFolds === toolOpen
      && current.turnFolds === turnOpen
    if (!connectingShell && liveItem > current.items) {
      let printedRows: number
      if (layoutSame) {
        // Same layout: the items already printed occupy exactly `prefixRows` rows of the
        // committed rows laid out at this layout. `rows.length` is not that number — after
        // a resize or layout change between commits the printed rows were wrapped at the
        // older layout, so a narrower layout makes it larger than the printed items' share
        // of the new layout (item rows that settle next were skipped) and a wider one makes
        // it smaller (rows already printed were emitted a second time) (re-audit M04).
        printedRows = current.prefixRows
      } else if (current.items === 0) {
        printedRows = 0
      } else {
        // The layout changed between commits: measure where the already-printed items end
        // at the current layout (through a private cache, so the live render's cache is
        // untouched) and append only the rows of the items that settled since.
        // The prefix measurement stays `includeStreaming: false` — and clears the live/draft
        // tail defensively — so it measures strictly `state.items.slice(0, current.items)` at
        // the current layout: no trailing spacer and no live rows, so the slice boundary
        // where the rows that settled since begin is exact (re-audit M04).
        const prefixState: SessionState = {
          ...state,
          items: state.items.slice(0, current.items),
          live: { reasoning: '', text: '', tools: {} },
          draft: undefined,
        }
        printedRows = buildLogLinesSplit(
          prefixState, contentWidth, expanded, palette, folds, staticPrefixCache.current, profile,
          undefined, { includeStreaming: false, rail: turnRail, banner: bannerStyle, density, timestamps },
        ).lines.length
      }
      const fresh = committedLines.slice(Math.min(printedRows, committedLines.length))
      if (fresh.length > 0) {
        current.rows = [...current.rows, ...inlineView(false, fresh, width)]
      }
      // The bookkeeping advances whenever the item boundary moves, even when the settled
      // items rendered no rows at all (reasoning under `thinking: 'off'`, an empty tool
      // block): an item that produces nothing still has to move the boundary, or it would
      // be re-examined — and re-measured — on every later commit (v0.6.3 review M01).
      current.width = contentWidth
      current.layoutKey = layoutKey
      current.thinking = state.thinking
      current.expanded = expanded
      current.reasoningFolds = reasoningOpen
      current.toolFolds = toolOpen
      current.turnFolds = turnOpen
      // The committed rows at this width cover every printed item, so they are the index the
      // next commit starts from — whatever widths the printed rows themselves carry.
      current.prefixRows = committedLines.length
      current.items = liveItem
      current.refs = state.items.slice(0, liveItem)
    }
    staticRows = current.rows
  }
  // Inline connecting shell: the provisional banner is kept out of the live tail too, so when
  // the real banner commits to `<Static>` it is the only banner the user ever sees (no
  // transient duplicate from a live row cleared as the static row prints).
  const liveTailView = inlineView(fullscreen, connectingShell ? [] : liveTail, width)
  const pickerRender = activePicker !== undefined && pickerView !== undefined ? safeRows(pickerView.lines, width) : []
  const activityView = safeRows(activity, width)
  const dockRender = safeRows(dockView, width)
  const queueRender = safeRows(queueView, width)
  const inputRender = safeRows(inputView, width)
  const bottomRender = safeRows(bottomLines, width)
  const ruleView = sanitizeRow(rule, width)

  return (
    <Box flexDirection="column" height={fullscreen ? rows : undefined}>
      {fullscreen
        ? (overlayRender !== undefined
          // The overlay owns the whole fullscreen frame: its own header, body and footer rows
          // are exactly `rows` of them.
          ? overlayRender.map((line, index) => <SpanLine key={`d${index}`} line={line} palette={palette} linksEnabled={linksEnabled} />)
          : (
            <Box flexDirection="column" height={viewportHeight}>
              {/* A zero-height viewport (a 20x8 terminal with the approval modal open) paints no
                  transcript rows at all: Ink would still lay out the first child of a zero-height
                  box and collide it with the modal. */}
              {(viewportHeight === 0 ? [] : displayedLines).map((line, index) => <SpanLine key={index} line={line} palette={palette} linksEnabled={linksEnabled} />)}
            </Box>
          ))
        : (
          // Always mounted in inline mode — an overlay swaps the live region below, never this
          // host, so its printed-row index survives the overlay being opened and closed.
          <Static key={`${state.sessionId}:${staticFeed.current.generation}`} items={staticRows}>
            {(line, index) => <SpanLine key={index} line={line} palette={palette} linksEnabled={linksEnabled} />}
          </Static>
        )}
      {overlayRender !== undefined
        // Inline: the overlay is the live region while it is open (bounded slice of header,
        // diff rows and footer; the printed rows above stay where they are).
        ? (!fullscreen
          ? overlayRender.map((line, index) => <SpanLine key={`d${index}`} line={line} palette={palette} linksEnabled={linksEnabled} />)
          : null)
        : (
          <>
            {!fullscreen && liveTailView.length > 0
              ? (
                // Inline mode only: the fullscreen viewport already paints `logLines`, which is
                // committed + live. Here `<Static>` owns the final rows only, so everything that
                // can still change — a running tool call, a worker lane, a `/btw` card that has
                // not settled, the streaming reply text — is its own live block above the
                // activity line, re-painted every frame instead of printed once.
                <Box flexDirection="column">
                  {liveTailView.map((line, index) => <SpanLine key={`s${index}`} line={line} palette={palette} linksEnabled={linksEnabled} />)}
                </Box>
              )
              : null}
            {activePicker !== undefined && pickerView !== undefined
              ? (
                <>
                  <Text> </Text>
                  {pickerRender.map((line, index) => <SpanLine key={`p${index}`} line={line} palette={palette} linksEnabled={linksEnabled} />)}
                </>
              )
              : (
                <>
                  {activityView.map((line, index) => <SpanLine key={`a${index}`} line={line} palette={palette} linksEnabled={linksEnabled} />)}
                  {dockRender.map((line, index) => <SpanLine key={`dock${index}`} line={line} palette={palette} linksEnabled={linksEnabled} />)}
                  {queueRender.map((line, index) => <SpanLine key={`q${index}`} line={line} palette={palette} linksEnabled={linksEnabled} />)}
                  <SpanLine line={ruleView} palette={palette} linksEnabled={linksEnabled} />
                  {inputRender.map((line, index) => <SpanLine key={`i${index}`} line={line} palette={palette} linksEnabled={linksEnabled} />)}
                  <SpanLine line={ruleView} palette={palette} linksEnabled={linksEnabled} />
                  {bottomRender.map((line, index) => <SpanLine key={`b${index}`} line={line} palette={palette} linksEnabled={linksEnabled} />)}
                </>
              )}
          </>
        )}
    </Box>
  )
}
