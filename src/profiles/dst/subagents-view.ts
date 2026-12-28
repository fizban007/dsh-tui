/**
 * Interactive DST `/subagents` overlay and transcript viewer.
 *
 * Profile-owned and profile-agnostic to the core: it builds a generic `ProfileOverlaySpec`
 * with two tabs (`Subagents`, `Transcript`), a key hook for selection/back/cancel/tab
 * switching, and an auto-refresh interval only while at least one relevant child is
 * running. Every row is sanitized/clamped so the fullscreen one-row invariant holds.
 */
import { environmentSecretValues, redactSecrets } from '../../core/redact.js'
import { BRIDGE_METHODS } from '../../core/bridge-contract.js'
import type { ProfileController, ProfileOverlayKey, ProfileOverlayKeyResult, ProfileOverlaySpec, ProfileOverlayTab } from '../types.js'
import {
  cellWidth, clampRow, mergeSpans, plain, sanitizeRow, sanitizeTerminalText, wrapParagraphs,
  type RenderedLine, type Span,
} from '../../ui/text.js'
import {
  dstState, dstSubagentTarget, mergeDstSubagentSnapshot, normalizeDstSubagentSnapshot, orderDstSubagents,
  type DstSubagentCapacity, type DstSubagentDiagnostic, type DstSubagentRow,
  type DstSubagentTokens,
} from './state.js'

export type DstTranscriptRowKind = 'user' | 'assistant' | 'tool-call' | 'tool-result' | 'notice' | 'error'

export interface DstTranscriptRow {
  kind: DstTranscriptRowKind
  turn?: number
  step?: number
  time?: number
  text?: string
  tool?: string
  callId?: string
  argsSummary?: string
  ok?: boolean
  inherited?: true
}

export interface DstTranscriptTiming {
  settledMs: number
  activeSince?: number
  elapsedMs: number
  lastTurnCompleted?: boolean
}

export interface DstTranscriptSnapshot {
  sessionId: string
  childSessionId: string
  name: string
  path?: string
  label?: string
  mode?: string
  provider?: string
  parentId?: string
  depth?: number
  status: string
  timing?: DstTranscriptTiming
  tokens?: DstSubagentTokens
  lastTurnCompleted: boolean
  continuable: boolean
  canSteer: boolean
  inheritedEventCount: number
  eventCount: number
  truncated: boolean
  rows: DstTranscriptRow[]
}

export type DstTranscriptFetch =
  | { kind: 'ok'; transcript: DstTranscriptSnapshot }
  | { kind: 'unavailable' }
  | { kind: 'stale' }
  | { kind: 'error'; message: string }

type SnapshotRowsFetch =
  | { kind: 'ok'; rows: DstSubagentRow[]; diagnostics: DstSubagentDiagnostic[]; capacity?: DstSubagentCapacity }
  | { kind: 'stale' }
  | { kind: 'error'; message: string }

interface SubagentsViewState {
  rows: DstSubagentRow[]
  diagnostics: DstSubagentDiagnostic[]
  capacity?: DstSubagentCapacity
  selectedId?: string
  tab: 0 | 1
  input?: DstSubagentInputState
  transcript?: DstTranscriptSnapshot
  transcriptKey?: string
  transcriptChildId?: string
  transcriptLoading: boolean
  transcriptError?: string
  external: boolean
  flash?: string
  closed: boolean
  transcriptRequestSeq: number
  inputRequestSeq: number
}

interface DstSubagentInputState {
  delivery: 'steer' | 'queue'
  text: string
  sending: boolean
  error?: string
}

export interface DstSubagentsOverlayInitial {
  rows: DstSubagentRow[]
  diagnostics?: readonly DstSubagentDiagnostic[]
  capacity?: DstSubagentCapacity
  initialTab?: 0 | 1
  selectedId?: string
  flash?: string
}

const MAX_TRANSCRIPT_VIEW_ROWS = 250
const MAX_TRANSCRIPT_VIEW_ROW_BYTES = 2048
const MAX_TAB_DIAGNOSTICS = 20
const MAX_CARD_LINES = 180
const VIEW_AUTO_REFRESH_MS = 1000

function isRecord(value: unknown): value is Record<string, any> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function finiteNonNegativeInt(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
    ? Math.trunc(value)
    : undefined
}

function boundUtf8(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return ''
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text
  let out = ''
  let used = 0
  const budget = Math.max(0, maxBytes - 3)
  for (const char of text) {
    const bytes = Buffer.byteLength(char, 'utf8')
    if (used + bytes > budget) break
    out += char
    used += bytes
  }
  return `${out.trimEnd()}…`
}

function cleanText(value: unknown, maxBytes = MAX_TRANSCRIPT_VIEW_ROW_BYTES): string {
  if (typeof value !== 'string' && typeof value !== 'number') return ''
  const stripped = sanitizeTerminalText(String(value))
  if (stripped.trim().length === 0) return ''
  return boundUtf8(redactSecrets(stripped, environmentSecretValues(process.env)), maxBytes)
}

function cleanLine(value: unknown, maxBytes: number): string {
  const text = cleanText(value, maxBytes).replace(/\s+/g, ' ').trim()
  return text.length > 0 ? boundUtf8(text, maxBytes) : ''
}

function errorMessage(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error ?? '')
  return cleanLine(raw, 240) || 'unknown error'
}

/** Defensively normalize the bridge's untrusted transcript reply. */
export function normalizeDstSubagentTranscript(
  raw: unknown,
  fallback: { sessionId?: string; childSessionId?: string } = {},
): DstTranscriptSnapshot {
  const record = isRecord(raw) ? raw : {}
  const rows: DstTranscriptRow[] = []
  const rawRows = Array.isArray(record.rows) ? record.rows : []
  for (const rawRow of rawRows) {
    if (!isRecord(rawRow)) continue
    const kind = rawRow.kind
    if (kind !== 'user' && kind !== 'assistant' && kind !== 'tool-call' && kind !== 'tool-result'
      && kind !== 'notice' && kind !== 'error') continue
    const row: DstTranscriptRow = { kind }
    const turn = finiteNonNegativeInt(rawRow.turn)
    const step = finiteNonNegativeInt(rawRow.step)
    const time = finiteNonNegativeInt(rawRow.time)
    if (turn !== undefined) row.turn = turn
    if (step !== undefined) row.step = step
    if (time !== undefined) row.time = time
    const text = cleanText(rawRow.text)
    if (text.length > 0) row.text = text
    const tool = cleanLine(rawRow.tool, 64)
    if (tool.length > 0) row.tool = tool
    const callId = cleanLine(rawRow.callId, 160)
    if (callId.length > 0) row.callId = callId
    const argsSummary = cleanLine(rawRow.argsSummary, 512)
    if (argsSummary.length > 0) row.argsSummary = argsSummary
    if (typeof rawRow.ok === 'boolean') row.ok = rawRow.ok
    if (rawRow.inherited === true) row.inherited = true
    rows.push(row)
  }
  const keptRows = rows.length > MAX_TRANSCRIPT_VIEW_ROWS
    ? rows.slice(rows.length - MAX_TRANSCRIPT_VIEW_ROWS)
    : rows
  let truncated = record.truncated === true || keptRows.length < rows.length
  let totalBytes = keptRows.reduce((sum, row) => sum
    + Buffer.byteLength(row.text ?? '', 'utf8')
    + Buffer.byteLength(row.argsSummary ?? '', 'utf8'), 0)
  while (keptRows.length > 0 && totalBytes > 64 * 1024) {
    const dropped = keptRows.shift()!
    totalBytes -= Buffer.byteLength(dropped.text ?? '', 'utf8')
      + Buffer.byteLength(dropped.argsSummary ?? '', 'utf8')
    truncated = true
  }
  const timingRaw = isRecord(record.timing) ? record.timing : undefined
  const settledMs = finiteNonNegativeInt(timingRaw?.settledMs)
  const elapsedMs = finiteNonNegativeInt(timingRaw?.elapsedMs)
  const activeSince = finiteNonNegativeInt(timingRaw?.activeSince)
  const timing: DstTranscriptTiming | undefined = settledMs !== undefined && elapsedMs !== undefined
    ? {
        settledMs,
        elapsedMs,
        ...(activeSince === undefined ? {} : { activeSince }),
        ...(typeof timingRaw?.lastTurnCompleted === 'boolean'
          ? { lastTurnCompleted: timingRaw.lastTurnCompleted } : {}),
      }
    : undefined
  const tokensRaw = isRecord(record.tokens) ? record.tokens : undefined
  const tokenTotals = tokensRaw === undefined
    ? undefined
    : {
        uncachedInputTokens: finiteNonNegativeInt(tokensRaw.uncachedInputTokens) ?? 0,
        outputTokens: finiteNonNegativeInt(tokensRaw.outputTokens) ?? 0,
        cacheReadTokens: finiteNonNegativeInt(tokensRaw.cacheReadTokens) ?? 0,
        cacheWriteTokens: finiteNonNegativeInt(tokensRaw.cacheWriteTokens) ?? 0,
      }
  const tokens: DstSubagentTokens | undefined = tokensRaw !== undefined && tokenTotals !== undefined
    ? {
        ...tokenTotals,
        total: finiteNonNegativeInt(tokensRaw.total)
          ?? tokenTotals.uncachedInputTokens + tokenTotals.outputTokens
            + tokenTotals.cacheReadTokens + tokenTotals.cacheWriteTokens,
      }
    : undefined
  const sessionId = cleanLine(record.sessionId, 160) || cleanLine(fallback.sessionId, 160)
  const childSessionId = cleanLine(record.childSessionId, 160) || cleanLine(fallback.childSessionId, 160)
  const path = cleanLine(record.path, 240)
  const name = cleanLine(record.name, 160) || path || childSessionId
  const label = cleanLine(record.label, 160)
  const mode = cleanLine(record.mode, 32)
  const provider = cleanLine(record.provider, 64)
  const parentId = cleanLine(record.parentId, 160)
  const depth = finiteNonNegativeInt(record.depth)
  return {
    sessionId,
    childSessionId,
    name,
    ...(path.length === 0 ? {} : { path }),
    ...(label.length === 0 ? {} : { label }),
    ...(mode.length === 0 ? {} : { mode }),
    ...(provider.length === 0 ? {} : { provider }),
    ...(parentId.length === 0 ? {} : { parentId }),
    ...(depth === undefined ? {} : { depth }),
    status: cleanLine(record.status, 24) || 'inactive',
    ...(timing === undefined ? {} : { timing }),
    ...(tokens === undefined ? {} : { tokens }),
    lastTurnCompleted: record.lastTurnCompleted === true,
    continuable: record.continuable === true,
    canSteer: record.canSteer === true,
    inheritedEventCount: finiteNonNegativeInt(record.inheritedEventCount) ?? 0,
    eventCount: finiteNonNegativeInt(record.eventCount) ?? rawRows.length,
    truncated,
    rows: keptRows,
  }
}

/** Read one transcript through the capability-gated bridge verb, fenced by session id. */
export async function fetchDstSubagentTranscript(
  controller: ProfileController,
  sessionId: string,
  childSessionId: string,
): Promise<DstTranscriptFetch> {
  if (!controller.getSnapshot().bridgeMethods.includes(BRIDGE_METHODS.dstSubagentTranscript)) {
    return { kind: 'unavailable' }
  }
  let raw: unknown
  try {
    raw = await controller.profileHost.request(BRIDGE_METHODS.dstSubagentTranscript, {
      sessionId,
      childSessionId,
    })
  } catch (error) {
    if (controller.getSnapshot().sessionId !== sessionId) return { kind: 'stale' }
    return { kind: 'error', message: errorMessage(error) }
  }
  if (controller.getSnapshot().sessionId !== sessionId) return { kind: 'stale' }
  const transcript = normalizeDstSubagentTranscript(raw, { sessionId, childSessionId })
  if (transcript.sessionId.length > 0 && transcript.sessionId !== sessionId) return { kind: 'stale' }
  if (transcript.childSessionId.length > 0 && transcript.childSessionId !== childSessionId) return { kind: 'stale' }
  return { kind: 'ok', transcript }
}

async function fetchSnapshotRows(controller: ProfileController, sessionId: string): Promise<SnapshotRowsFetch> {
  if (!controller.getSnapshot().bridgeMethods.includes(BRIDGE_METHODS.dstSubagents)) {
    return { kind: 'ok', rows: orderDstSubagents(dstState(controller.getSnapshot()).subagents), diagnostics: [] }
  }
  let raw: unknown
  try {
    raw = await controller.profileHost.request(BRIDGE_METHODS.dstSubagents, { sessionId })
  } catch (error) {
    if (controller.getSnapshot().sessionId !== sessionId) return { kind: 'stale' }
    return { kind: 'error', message: errorMessage(error) }
  }
  if (controller.getSnapshot().sessionId !== sessionId) return { kind: 'stale' }
  const snapshot = normalizeDstSubagentSnapshot(raw)
  if (snapshot.sessionId !== undefined && snapshot.sessionId !== sessionId) return { kind: 'stale' }
  const current = dstState(controller.getSnapshot())
  const merged = mergeDstSubagentSnapshot(snapshot.rows, current.subagents, snapshot.capacity)
  if (Object.keys(merged).length > 0 || Object.keys(current.subagents).length > 0) {
    controller.profileHost.set({ profileState: { ...current, subagents: merged } })
  }
  return {
    kind: 'ok',
    rows: orderDstSubagents(merged),
    diagnostics: snapshot.diagnostics,
    ...(snapshot.capacity === undefined ? {} : { capacity: snapshot.capacity }),
  }
}

// ---- formatting/rendering helpers --------------------------------------------------------------------------------- //

function shortId(id: string, length = 8): string {
  return id.length > length ? id.slice(0, length) : id
}

function formatDuration(ms: number | undefined): string {
  if (ms === undefined || !Number.isFinite(ms) || ms < 0) return ''
  if (ms < 1000) return `${Math.round(ms)}ms`
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`
  const minutes = Math.floor(ms / 60_000)
  const seconds = Math.floor((ms % 60_000) / 1000)
  return `${minutes}m${String(seconds).padStart(2, '0')}s`
}

function formatTokens(tokens: DstSubagentTokens | undefined): string {
  if (tokens === undefined || tokens.total <= 0) return ''
  const total = tokens.total
  if (total >= 1_000_000) return `${(total / 1_000_000).toFixed(1)}M tok`
  if (total >= 1000) return `${(total / 1000).toFixed(1)}k tok`
  return `${total} tok`
}

function statusGlyph(status: string): string {
  if (status === 'running') return '⠋'
  if (status === 'idle') return '○'
  if (status === 'done') return '✓'
  if (status === 'error') return '✗'
  if (status === 'external') return '↗'
  return '·'
}

function statusColor(status: string): string {
  if (status === 'running' || status === 'idle') return 'accent'
  if (status === 'done') return 'ok'
  if (status === 'error') return 'err'
  if (status === 'external') return 'warn'
  return 'dim'
}

function rowIsExternal(row: DstSubagentRow): boolean {
  return row.entry.mode === 'external' || row.entry.status === 'external'
}

function rowTarget(row: DstSubagentRow): string {
  return dstSubagentTarget(row.entry)
}

function selectedRow(view: SubagentsViewState): DstSubagentRow | undefined {
  if (view.selectedId === undefined) return view.rows[0]
  return view.rows.find(row => row.childId === view.selectedId) ?? view.rows[0]
}

function makeRow(spans: Span[], width: number): RenderedLine {
  const limit = Math.max(1, Math.floor(Number.isFinite(width) && width > 0 ? width : 80))
  const cleaned = mergeSpans(spans.map(span => ({
    ...span,
    text: sanitizeTerminalText(span.text).replace(/[\r\n]/g, ' '),
  })))
  const bounded = cellWidth(plain(cleaned)) > limit ? clampRow(cleaned, limit) : cleaned
  return sanitizeRow({ spans: bounded, decor: 0 }, limit)
}

function pushWrappedSpans(
  out: RenderedLine[],
  prefix: Span[],
  content: Span[],
  width: number,
): void {
  const limit = Math.max(1, Math.floor(Number.isFinite(width) && width > 0 ? width : 80))
  const prefixText = plain(prefix)
  const prefixWidth = cellWidth(prefixText)
  const room = Math.max(4, limit - prefixWidth)
  const wrapped = wrapParagraphs(content, room)
  if (wrapped.length === 0) {
    out.push(makeRow(prefix, limit))
    return
  }
  wrapped.forEach((line, index) => {
    out.push(makeRow(index === 0
      ? [...prefix, ...line.spans]
      : [{ text: ' '.repeat(prefixWidth) }, ...line.spans], limit))
  })
}

function formatStatusCounts(view: SubagentsViewState): string {
  const running = view.rows.filter(row => row.entry.status === 'running').length
  const idle = view.rows.filter(row => row.entry.status === 'idle').length
  const finished = view.rows.length - running - idle
  const counts: string[] = []
  if (running > 0) counts.push(`${running} running`)
  if (idle > 0) counts.push(`${idle} idle`)
  if (finished > 0) counts.push(`${finished} recent`)
  if (view.diagnostics.length > 0) counts.push(`${view.diagnostics.length} diagnostic`)
  if (counts.length === 0) counts.push('0')
  const capacity = view.capacity !== undefined && view.capacity.limit > 0
    ? ` · capacity ${view.capacity.running}/${view.capacity.limit}`
    : ''
  return `Subagents (${counts.join(' · ')})${capacity}`
}

/** Sanitized, width-clamped inline steer/queue input bar with mode/cursor/status. */
function pushInputBar(view: SubagentsViewState, width: number, out: RenderedLine[]): void {
  const input = view.input
  if (input === undefined) return
  const label = input.delivery === 'queue' ? 'Queue' : 'Steer'
  const prefix: Span[] = [{ text: `${label} ▸ `, color: 'accent', bold: true }]
  const body: Span[] = input.text.length === 0
    ? [{ text: '▏', color: 'accent', bold: true }]
    : [{ text: input.text }, { text: '▏', color: 'accent', bold: true }]
  pushWrappedSpans(out, prefix, body, width)
  if (input.sending) {
    out.push(makeRow([{ text: '  Sending…', color: 'accent' }], width))
  } else if (input.error !== undefined && input.error.length > 0) {
    out.push(makeRow([{ text: `  ${cleanLine(input.error, 220)}`, color: 'err' }], width))
  } else {
    out.push(makeRow([{ text: '  Tab toggle Steer/Queue · Enter send · Esc cancel', dim: true }], width))
  }
}

function renderSubagentsTab(view: SubagentsViewState, width: number): RenderedLine[] {
  const out: RenderedLine[] = []
  if (view.input !== undefined) pushInputBar(view, width, out)
  const headerSpans: Span[] = [{ text: formatStatusCounts(view), color: 'accent', bold: true }]
  if (view.flash !== undefined && view.flash.length > 0) {
    headerSpans.push({ text: ` · ${cleanLine(view.flash, 120)}`, color: 'warn' })
  }
  out.push(makeRow(headerSpans, width))
  if (view.rows.length === 0) {
    out.push(makeRow([{ text: '  No subagents in this session.', dim: true }], width))
  }
  for (const row of view.rows) {
    const selected = row.childId === view.selectedId
    const status = row.entry.status
    const role = cleanLine(row.entry.path ?? row.entry.name ?? row.entry.provider, 120) || 'subagent'
    const label = cleanLine(row.entry.label, 80)
    const mode = cleanLine(row.entry.mode, 32)
    const provider = cleanLine(row.entry.provider, 64)
    const indent = (row.entry.depth ?? 1) > 1 ? `  ${'  '.repeat(Math.min(4, (row.entry.depth ?? 1) - 1))}` : ''
    const spans: Span[] = [
      { text: selected ? '▸ ' : '  ', color: selected ? 'accent' : 'dim', bold: selected },
      { text: `#${row.index} `, bold: true },
      { text: `${statusGlyph(status)} `, color: statusColor(status), bold: true },
    ]
    if (indent.length > 0) spans.push({ text: indent })
    spans.push({ text: role, bold: selected }, { text: ` · ${cleanLine(shortId(rowTarget(row)), 16)}`, dim: true })
    if (label.length > 0 && label.toLowerCase() !== role.toLowerCase()) spans.push({ text: ` · ${label}`, dim: true })
    if (provider.length > 0 && provider.toLowerCase() !== role.toLowerCase()) spans.push({ text: ` · ${provider}`, dim: true })
    if (mode.length > 0) spans.push({ text: ` · ${mode}`, dim: true })
    const latest = row.entry.steps.at(-1)?.text ?? row.entry.latestText
    if ((status === 'running' || status === 'idle') && latest !== undefined) {
      const activity = cleanLine(latest, 80)
      if (activity.length > 0) spans.push({ text: ` · ${activity}`, dim: true })
    }
    const duration = status === 'running' || status === 'idle'
      ? (row.entry.elapsedMs ?? row.entry.durationMs)
      : (row.entry.durationMs ?? row.entry.elapsedMs)
    const formattedDuration = formatDuration(duration)
    if (formattedDuration.length > 0) spans.push({ text: ` · ${formattedDuration}`, dim: true })
    const tokenText = formatTokens(row.entry.tokens)
    if (tokenText.length > 0) spans.push({ text: ` · ${tokenText}`, dim: true })
    out.push(makeRow(spans, width))
  }
  const diagnostics = view.diagnostics.slice(0, MAX_TAB_DIAGNOSTICS)
  for (const diagnostic of diagnostics) {
    const label = cleanLine(diagnostic.path ?? diagnostic.name ?? diagnostic.id, 120) || cleanLine(diagnostic.id, 120)
    out.push(makeRow([
      { text: '  ⚠ ', color: 'warn' },
      { text: label, bold: true },
      { text: ` · diagnostic · ${cleanLine(diagnostic.reason, 24)}`, color: 'warn' },
    ], width))
  }
  if (view.diagnostics.length > diagnostics.length) {
    out.push(makeRow([{ text: `  … +${view.diagnostics.length - diagnostics.length} more`, dim: true }], width))
  }
  return out
}

function pushTranscriptHeader(view: SubagentsViewState, width: number, out: RenderedLine[]): void {
  const row = selectedRow(view)
  const transcript = view.transcript
  const targetId = transcript?.childSessionId ?? (row === undefined ? '' : rowTarget(row))
  const name = transcript?.name
    ?? cleanLine(row?.entry.path ?? row?.entry.name ?? row?.entry.provider, 120)
  const displayName = name.length > 0 ? name : 'subagent'
  const status = transcript?.status ?? row?.entry.status ?? 'inactive'
  const mode = transcript?.mode ?? row?.entry.mode
  const provider = transcript?.provider ?? row?.entry.provider
  const depth = transcript?.depth ?? row?.entry.depth
  const parentId = transcript?.parentId ?? row?.entry.parentSessionId
  const elapsed = transcript?.timing?.elapsedMs
    ?? row?.entry.elapsedMs
    ?? row?.entry.durationMs
  const tokens = transcript?.tokens ?? row?.entry.tokens
  const index = row?.index
  const first: Span[] = [
    ...(index === undefined ? [] : [{ text: `#${index} `, bold: true as const }]),
    { text: `${statusGlyph(status)} `, color: statusColor(status), bold: true as const },
    { text: displayName, bold: true, color: 'accent' },
    { text: ` · ${status}`, color: statusColor(status) },
  ]
  const second: string[] = []
  if (targetId.length > 0) second.push(`id ${shortId(targetId)}`)
  if (mode !== undefined && mode.length > 0) second.push(mode)
  if (provider !== undefined && provider.length > 0) second.push(provider)
  if (depth !== undefined) second.push(`depth ${depth}`)
  if (parentId !== undefined && parentId.length > 0) second.push(`parent ${shortId(parentId)}`)
  pushWrappedSpans(out, [], first, width)
  if (second.length > 0) {
    out.push(makeRow([{ text: `  ${second.join(' · ')}`, dim: true }], width))
  }
  const stats: string[] = []
  const duration = formatDuration(elapsed)
  if (duration.length > 0) stats.push(duration)
  const tokenText = formatTokens(tokens)
  if (tokenText.length > 0) stats.push(tokenText)
  if (transcript !== undefined) {
    stats.push(`events ${transcript.eventCount}`)
    stats.push(`inherited ${transcript.inheritedEventCount}`)
    if (transcript.truncated) stats.push('truncated')
    if (transcript.lastTurnCompleted) stats.push('last turn completed')
    if (transcript.continuable) stats.push(transcript.canSteer ? 'continuable · steerable' : 'continuable')
  } else if (row !== undefined) {
    stats.push(row.entry.status)
  }
  if (stats.length > 0) out.push(makeRow([{ text: `  ${stats.join(' · ')}`, dim: true }], width))
  if (view.flash !== undefined && view.flash.length > 0) {
    out.push(makeRow([{ text: `  ! ${cleanLine(view.flash, 160)}`, color: 'warn' }], width))
  }
}

function transcriptRowPrefix(row: DstTranscriptRow, inherited: boolean): Span[] {
  const prefix: Span[] = []
  if (inherited) prefix.push({ text: '[inherited] ', dim: true })
  if (row.turn !== undefined) {
    prefix.push({ text: `t${row.turn}${row.step === undefined ? '' : `.${row.step}`} `, dim: true })
  }
  if (row.kind === 'user') prefix.push({ text: '› ', color: 'accent', bold: true })
  else if (row.kind === 'assistant') prefix.push({ text: '◆ ', color: 'accent' })
  else if (row.kind === 'tool-call') prefix.push({ text: '→ ', color: 'accent', bold: true })
  else if (row.kind === 'tool-result') {
    prefix.push({
      text: row.ok === false ? '✗ ' : '✓ ',
      color: row.ok === false ? 'err' : 'ok',
      bold: true,
    })
  } else if (row.kind === 'notice') prefix.push({ text: '• ', dim: true })
  else prefix.push({ text: '✗ ', color: 'err', bold: true })
  return prefix
}

function transcriptRowContent(row: DstTranscriptRow): Span[] {
  const content: Span[] = []
  if (row.kind === 'tool-call') {
    if (row.tool !== undefined && row.tool.length > 0) content.push({ text: row.tool, bold: true, color: 'accent' })
    const detail = row.argsSummary ?? row.text ?? ''
    if (detail.length > 0) content.push({ text: content.length > 0 ? ` ${detail}` : detail })
    return content
  }
  if (row.kind === 'tool-result') {
    if (row.tool !== undefined && row.tool.length > 0) content.push({ text: row.tool, bold: true })
    if (row.text !== undefined && row.text.length > 0) {
      content.push({ text: content.length > 0 ? ` · ${row.text}` : row.text, ...(row.ok === false ? { color: 'err' } : {}) })
    }
    return content
  }
  if (row.text !== undefined && row.text.length > 0) {
    content.push({ text: row.text, ...(row.kind === 'error' ? { color: 'err' } : {}) })
  }
  return content
}

function renderTranscriptTab(view: SubagentsViewState, width: number): RenderedLine[] {
  const out: RenderedLine[] = []
  if (view.input !== undefined) pushInputBar(view, width, out)
  pushTranscriptHeader(view, width, out)
  if (view.transcriptLoading) {
    out.push(makeRow([{ text: '  Loading transcript…', color: 'accent' }], width))
    return out
  }
  if (view.external) {
    out.push(makeRow([{ text: '  External subagent · no local transcript.', dim: true }], width))
    return out
  }
  if (view.transcriptError !== undefined) {
    out.push(makeRow([{ text: `  Transcript failed: ${cleanLine(view.transcriptError, 240)}`, color: 'err' }], width))
    return out
  }
  const transcript = view.transcript
  if (transcript === undefined) {
    out.push(makeRow([{ text: '  Select a subagent to view its transcript.', dim: true }], width))
    return out
  }
  if (transcript.rows.length === 0) {
    out.push(makeRow([{ text: '  (no transcript rows)', dim: true }], width))
    return out
  }
  let inheritedStarted = false
  let childSeparatorShown = false
  for (const row of transcript.rows) {
    const inherited = row.inherited === true
    if (inherited) {
      if (!inheritedStarted) {
        inheritedStarted = true
        out.push(makeRow([{ text: '── inherited from fork parent ──', dim: true }], width))
      }
    } else if (inheritedStarted && !childSeparatorShown) {
      childSeparatorShown = true
      out.push(makeRow([{ text: '── child transcript ──', color: 'accent', bold: true }], width))
    }
    const prefix = transcriptRowPrefix(row, inherited)
    const content = transcriptRowContent(row)
    pushWrappedSpans(out, prefix, content.length > 0 ? content : [{ text: '' }], width)
  }
  return out
}

/** Bounded transcript info-card rows for controllers without the overlay seam. */
export function transcriptCardLines(
  transcript: DstTranscriptSnapshot,
  width: number,
  row?: DstSubagentRow,
): Span[][] {
  const view: SubagentsViewState = {
    rows: row === undefined ? [] : [row],
    diagnostics: [],
    ...(row === undefined ? {} : { selectedId: row.childId }),
    tab: 1,
    transcript,
    transcriptKey: row?.childId,
    transcriptChildId: transcript.childSessionId,
    transcriptLoading: false,
    external: false,
    closed: false,
    transcriptRequestSeq: 0,
    inputRequestSeq: 0,
  }
  const lines = renderTranscriptTab(view, width)
  const combined = [
    makeRow([{ text: 'Subagent transcript', color: 'accent', bold: true }], width),
    ...lines,
  ]
  if (combined.length > MAX_CARD_LINES) {
    const shown = combined.slice(0, MAX_CARD_LINES)
    shown.push(makeRow([{ text: `… +${combined.length - MAX_CARD_LINES} lines`, dim: true }], width))
    return shown.map(line => line.spans)
  }
  return combined.map(line => line.spans)
}

// ---- interactive view --------------------------------------------------------------------------------------------- //

function autoRefreshMs(view: SubagentsViewState): number | undefined {
  if (view.input !== undefined) return undefined
  if (view.tab === 0) {
    return view.rows.some(row => row.entry.status === 'running') ? VIEW_AUTO_REFRESH_MS : undefined
  }
  const row = selectedRow(view)
  const running = row?.entry.status === 'running' || view.transcript?.status === 'running'
  return running ? VIEW_AUTO_REFRESH_MS : undefined
}

function selectionScroll(view: SubagentsViewState, currentScroll: number, viewportRows: number): number {
  const row = selectedRow(view)
  if (row === undefined) return Math.max(0, currentScroll)
  const index = view.rows.findIndex(entry => entry.childId === row.childId)
  if (index < 0) return Math.max(0, currentScroll)
  // Tab 0 has one header row followed by one single-line row per child.
  const line = 1 + index
  const viewport = Math.max(1, Math.floor(Number.isFinite(viewportRows) ? viewportRows : 1))
  let scroll = Math.max(0, Math.floor(Number.isFinite(currentScroll) ? currentScroll : 0))
  if (line < scroll) scroll = Math.max(0, line - 1)
  else if (line >= scroll + viewport) scroll = line - viewport + 1
  return Math.max(0, scroll)
}

function selectionKey(key: ProfileOverlayKey): 'next' | 'previous' | 'first' | 'last' | undefined {
  if (key.ctrl || key.meta) return undefined
  if (key.down || (key.chunk === 'j' && !key.shift)) return 'next'
  if (key.up || (key.chunk === 'k' && !key.shift)) return 'previous'
  if (key.home || key.chunk === 'g') return 'first'
  if (key.end || key.chunk === 'G') return 'last'
  return undefined
}

/**
 * Open the interactive `/subagents` overlay. `initial` may select a child and start on
 * the Transcript tab (direct `/subagents <target>`); the transcript loads asynchronously
 * and re-opens the overlay with the loaded spec while the loading state stays visible.
 */
export function openDstSubagentsOverlay(
  controller: ProfileController,
  initial: DstSubagentsOverlayInitial,
): void {
  if (typeof controller.openOverlay !== 'function') return
  const view: SubagentsViewState = {
    rows: initial.rows,
    diagnostics: [...(initial.diagnostics ?? [])],
    ...(initial.capacity === undefined ? {} : { capacity: initial.capacity }),
    selectedId: initial.selectedId ?? initial.rows[0]?.childId,
    tab: initial.initialTab ?? 0,
    transcriptLoading: false,
    external: false,
    ...(initial.flash === undefined ? {} : { flash: initial.flash }),
    closed: false,
    transcriptRequestSeq: 0,
    inputRequestSeq: 0,
  }
  if (view.selectedId !== undefined && !view.rows.some(row => row.childId === view.selectedId)) {
    view.selectedId = view.rows[0]?.childId
  }

  const startTranscriptLoad = (row: DstSubagentRow): void => {
    const childKey = row.childId
    const targetId = rowTarget(row)
    const seq = ++view.transcriptRequestSeq
    view.transcriptKey = childKey
    view.transcriptChildId = targetId
    view.transcript = undefined
    view.transcriptError = undefined
    view.external = rowIsExternal(row)
    view.transcriptLoading = !view.external
    if (view.external) return
    const sessionId = controller.getSnapshot().sessionId
    void (async () => {
      const fetched = await fetchDstSubagentTranscript(controller, sessionId, targetId)
      if (view.closed || seq !== view.transcriptRequestSeq) return
      if (controller.getSnapshot().sessionId !== sessionId) return
      if (fetched.kind === 'stale') return
      view.transcriptLoading = false
      if (fetched.kind === 'unavailable') {
        view.transcriptError = 'subagent transcript is unavailable in this bridge'
      } else if (fetched.kind === 'error') {
        view.transcriptError = fetched.message
      } else {
        view.transcript = fetched.transcript
      }
      if (!view.closed && view.tab === 1 && view.selectedId === childKey) {
        controller.openOverlay?.(buildSpec())
      }
    })()
  }

  const refreshView = async (): Promise<'ok' | 'stale' | 'error'> => {
    const sessionId = controller.getSnapshot().sessionId
    const fetched = await fetchSnapshotRows(controller, sessionId)
    if (view.closed || controller.getSnapshot().sessionId !== sessionId) return 'stale'
    if (fetched.kind === 'stale') return 'stale'
    if (fetched.kind === 'error') {
      view.flash = `refresh failed: ${fetched.message}`
      return 'error'
    }
    view.rows = fetched.rows
    view.diagnostics = fetched.diagnostics
    if (fetched.capacity === undefined) delete view.capacity
    else view.capacity = fetched.capacity
    if (view.selectedId === undefined || !view.rows.some(row => row.childId === view.selectedId)) {
      view.selectedId = view.rows[0]?.childId
    }
    if (view.tab === 1) {
      const row = selectedRow(view)
      if (row === undefined) {
        view.transcript = undefined
        view.transcriptChildId = undefined
        view.transcriptKey = undefined
        view.transcriptLoading = false
        view.transcriptError = undefined
        view.external = false
      } else if (rowIsExternal(row)) {
        view.transcript = undefined
        view.transcriptChildId = rowTarget(row)
        view.transcriptKey = row.childId
        view.transcriptLoading = false
        view.transcriptError = undefined
        view.external = true
      } else {
        const childKey = row.childId
        const targetId = rowTarget(row)
        const seq = ++view.transcriptRequestSeq
        const fetchedTranscript = await fetchDstSubagentTranscript(controller, sessionId, targetId)
        if (view.closed || controller.getSnapshot().sessionId !== sessionId) return 'stale'
        if (seq === view.transcriptRequestSeq && view.tab === 1 && view.selectedId === childKey) {
          view.transcriptKey = childKey
          view.transcriptChildId = targetId
          view.external = false
          view.transcriptLoading = false
          if (fetchedTranscript.kind === 'stale') return 'stale'
          if (fetchedTranscript.kind === 'unavailable') {
            view.transcriptError = 'subagent transcript is unavailable in this bridge'
          } else if (fetchedTranscript.kind === 'error') {
            view.transcriptError = fetchedTranscript.message
          } else {
            view.transcriptError = undefined
            view.transcript = fetchedTranscript.transcript
          }
        }
      }
    }
    return 'ok'
  }

  const buildSpec = (): ProfileOverlaySpec => {
    const tabs: readonly ProfileOverlayTab[] = [
      { id: 'subagents', label: 'Subagents', render: width => renderSubagentsTab(view, width) },
      { id: 'transcript', label: 'Transcript', render: width => renderTranscriptTab(view, width) },
    ]
    const refreshMs = autoRefreshMs(view)
    const hints = view.input !== undefined
      ? ['Enter send', 'Tab steer/queue', 'Esc cancel']
      : view.tab === 0
        ? ['j/k select', 'Enter transcript', 'c cancel']
        : ['b back', 'c cancel']
    return {
      title: 'Subagents',
      tabs,
      ...(view.input === undefined
        ? {
            reload: async () => {
              const result = await refreshView()
              if (view.closed || result === 'stale') return undefined
              return buildSpec()
            },
          }
        : {}),
      onKey: (key, ctx) => handleOverlayKey(key, ctx),
      onPaste: (text, ctx) => handleOverlayPaste(text, ctx),
      footerHints: hints,
      initialTabIndex: view.tab,
      ...(refreshMs === undefined ? {} : { autoRefreshMs: refreshMs }),
      onClose: () => {
        view.closed = true
        view.transcriptRequestSeq += 1
        view.inputRequestSeq += 1
      },
    }
  }

  const switchTab = (
    target: 0 | 1,
    viewportRows: number,
  ): ProfileOverlayKeyResult => {
    view.tab = target
    view.flash = undefined
    if (target === 1) {
      const row = selectedRow(view)
      if (row !== undefined) startTranscriptLoad(row)
      return { handled: true, spec: buildSpec(), tabIndex: 1, scroll: 0 }
    }
    const scroll = selectionScroll(view, 0, viewportRows)
    return { handled: true, spec: buildSpec(), tabIndex: 0, scroll }
  }

  const moveSelection = (
    move: 'next' | 'previous' | 'first' | 'last',
    currentScroll: number,
    viewportRows: number,
  ): ProfileOverlayKeyResult => {
    view.flash = undefined
    if (view.rows.length === 0) {
      return { handled: true, spec: buildSpec(), tabIndex: 0, scroll: 0 }
    }
    let index = view.rows.findIndex(row => row.childId === view.selectedId)
    if (index < 0) index = 0
    let next = index
    if (move === 'next') next = Math.min(view.rows.length - 1, index + 1)
    else if (move === 'previous') next = Math.max(0, index - 1)
    else if (move === 'first') next = 0
    else next = view.rows.length - 1
    view.selectedId = view.rows[next]?.childId ?? view.selectedId
    const scroll = selectionScroll(view, currentScroll, viewportRows)
    return { handled: true, spec: buildSpec(), tabIndex: view.tab, scroll }
  }

  const cancelSelected = async (row: DstSubagentRow, sessionId: string): Promise<ProfileOverlayKeyResult> => {
    const client = controller.getSnapshot()
    if (!client.bridgeMethods.includes(BRIDGE_METHODS.dstSubagentCancel)) {
      view.flash = 'Subagent cancel is unavailable in this bridge'
      return { handled: true, spec: buildSpec() }
    }
    const running = row.entry.status === 'running' || view.transcript?.status === 'running'
    if (!running) {
      view.flash = `Subagent #${row.index} (${shortId(rowTarget(row))}) is not running`
      return { handled: true, spec: buildSpec() }
    }
    const targetId = rowTarget(row)
    const reference = `#${row.index} (${shortId(targetId)})`
    try {
      const result = await controller.profileHost.request(BRIDGE_METHODS.dstSubagentCancel, {
        sessionId,
        targetSessionId: targetId,
      }) as { cancelled?: unknown }
      if (view.closed || controller.getSnapshot().sessionId !== sessionId) return { handled: true }
      view.flash = result?.cancelled === true
        ? `Cancellation requested for subagent ${reference}`
        : `Subagent ${reference} was not cancelled`
    } catch (error) {
      if (view.closed || controller.getSnapshot().sessionId !== sessionId) return { handled: true }
      view.flash = `subagent cancel failed: ${errorMessage(error)}`
    }
    await refreshView()
    if (view.closed || controller.getSnapshot().sessionId !== sessionId) return { handled: true }
    return { handled: true, spec: buildSpec() }
  }

  const removeLastCodePoint = (text: string): string => {
    const chars = Array.from(text)
    if (chars.length === 0) return text
    chars.pop()
    return chars.join('')
  }

  const beginInput = (): ProfileOverlayKeyResult => {
    if (!controller.getSnapshot().bridgeMethods.includes(BRIDGE_METHODS.dstSubagentSteer)) {
      view.flash = 'Subagent steer is unavailable in this bridge'
      return { handled: true, spec: buildSpec(), tabIndex: view.tab, scroll: 0 }
    }
    const row = selectedRow(view)
    if (row === undefined) {
      view.flash = 'No subagent selected'
      return { handled: true, spec: buildSpec(), tabIndex: view.tab, scroll: 0 }
    }
    const mode = row.entry.mode ?? view.transcript?.mode ?? 'unknown'
    if (rowIsExternal(row) || mode !== 'continuable') {
      view.flash = `Subagent #${row.index} (${shortId(rowTarget(row))}) is not continuable (mode ${cleanLine(mode, 24)})`
      return { handled: true, spec: buildSpec(), tabIndex: view.tab, scroll: 0 }
    }
    view.flash = undefined
    view.input = { delivery: 'steer', text: '', sending: false }
    return { handled: true, spec: buildSpec(), tabIndex: view.tab, scroll: 0 }
  }

  const submitInput = (): ProfileOverlayKeyResult => {
    const input = view.input
    if (input === undefined) return { handled: false }
    if (input.sending) return { handled: true, spec: buildSpec(), tabIndex: view.tab, scroll: 0 }
    if (!controller.getSnapshot().bridgeMethods.includes(BRIDGE_METHODS.dstSubagentSteer)) {
      input.error = 'subagent steer is unavailable in this bridge'
      view.flash = input.error
      return { handled: true, spec: buildSpec(), tabIndex: view.tab, scroll: 0 }
    }
    if (input.text.trim().length === 0) {
      input.error = 'Enter a message to send'
      view.flash = input.error
      return { handled: true, spec: buildSpec(), tabIndex: view.tab, scroll: 0 }
    }
    const row = selectedRow(view)
    if (row === undefined) {
      view.input = undefined
      view.flash = 'No subagent selected'
      return { handled: true, spec: buildSpec(), tabIndex: view.tab, scroll: 0 }
    }
    const targetId = rowTarget(row)
    const rowIndex = row.index
    const delivery = input.delivery
    const text = input.text
    const sessionId = controller.getSnapshot().sessionId
    const seq = ++view.inputRequestSeq
    input.sending = true
    input.error = undefined
    void (async () => {
      try {
        const result = await controller.profileHost.request(BRIDGE_METHODS.dstSubagentSteer, {
          sessionId,
          childSessionId: targetId,
          text,
          delivery,
        }) as { messageId?: unknown } | undefined
        if (view.closed || seq !== view.inputRequestSeq || controller.getSnapshot().sessionId !== sessionId) return
        const messageId = typeof result?.messageId === 'string' ? cleanLine(result.messageId, 120) : ''
        const label = delivery === 'queue' ? 'Queue sent' : 'Steer sent'
        const receipt = `${label} to subagent #${rowIndex} (${shortId(targetId)})${messageId.length === 0 ? '' : ` · ${messageId}`}`
        view.input = undefined
        view.flash = receipt
        await refreshView()
        if (view.closed || controller.getSnapshot().sessionId !== sessionId) return
        if (view.flash?.startsWith('refresh failed:') === true) view.flash = receipt
        controller.openOverlay?.(buildSpec())
      } catch (error) {
        if (view.closed || seq !== view.inputRequestSeq || controller.getSnapshot().sessionId !== sessionId) return
        const message = `subagent ${delivery} failed: ${errorMessage(error)}`
        if (view.input !== undefined) {
          view.input.sending = false
          view.input.error = message
        }
        view.flash = message
        controller.openOverlay?.(buildSpec())
      }
    })()
    return { handled: true, spec: buildSpec(), tabIndex: view.tab, scroll: 0 }
  }

  const handleInputKey = (
    key: ProfileOverlayKey,
    ctx: { tabIndex: number; scroll: number; viewportRows: number },
  ): ProfileOverlayKeyResult => {
    const input = view.input
    if (input === undefined) return { handled: false }
    const current = (): ProfileOverlayKeyResult => ({
      handled: true, spec: buildSpec(), tabIndex: view.tab, scroll: ctx.scroll,
    })
    if (key.escape) {
      if (input.sending) return current()
      view.input = undefined
      view.flash = undefined
      view.inputRequestSeq += 1
      const scroll = view.tab === 0 ? selectionScroll(view, 0, ctx.viewportRows) : 0
      return { handled: true, spec: buildSpec(), tabIndex: view.tab, scroll }
    }
    if (input.sending) return current()
    if ((key.tab || key.shiftTab) && !key.ctrl && !key.meta) {
      input.delivery = input.delivery === 'steer' ? 'queue' : 'steer'
      input.error = undefined
      view.flash = undefined
      return current()
    }
    if (key.enter) return submitInput()
    if (key.backspace || key.delete) {
      input.text = removeLastCodePoint(input.text)
      input.error = undefined
      view.flash = undefined
      return current()
    }
    if (key.ctrl || key.meta) return current()
    const special = key.up || key.down || key.left || key.right || key.pageUp || key.pageDown
      || key.home || key.end || key.enter || key.escape || key.backspace || key.delete
      || key.tab || key.shiftTab
    if (!special && key.chunk.length > 0) {
      input.text += key.chunk
      input.error = undefined
      view.flash = undefined
      return current()
    }
    return current()
  }

  const handleOverlayPaste = (
    text: string,
    ctx: { tabIndex: number; scroll: number; viewportRows: number },
  ): ProfileOverlayKeyResult => {
    if (view.closed) return { handled: false }
    view.tab = ctx.tabIndex === 1 ? 1 : 0
    if (view.input === undefined) return { handled: false }
    if (!view.input.sending && text.length > 0) {
      view.input.text += text
      view.input.error = undefined
      view.flash = undefined
    }
    return { handled: true, spec: buildSpec(), tabIndex: view.tab, scroll: ctx.scroll }
  }

  const handleOverlayKey = (
    key: ProfileOverlayKey,
    ctx: { tabIndex: number; scroll: number; viewportRows: number },
  ): ProfileOverlayKeyResult | Promise<ProfileOverlayKeyResult> => {
    if (view.closed) return { handled: false }
    view.tab = ctx.tabIndex === 1 ? 1 : 0
    const currentTab = view.tab
    if (view.input !== undefined) return handleInputKey(key, ctx)
    if ((key.chunk === 'i' || key.chunk === 's') && !key.ctrl && !key.meta && !key.shift) {
      return beginInput()
    }
    if (key.chunk === 'r' && !key.ctrl && !key.meta && !key.shift) {
      view.flash = undefined
      return { handled: false }
    }
    if (key.escape || (key.chunk === 'q' && !key.ctrl && !key.meta && !key.shift)) {
      return { handled: false }
    }
    if ((key.tab || key.shiftTab) && !key.ctrl && !key.meta) {
      const target = view.tab === 0 ? 1 : 0
      return switchTab(target, ctx.viewportRows)
    }
    if (currentTab === 0) {
      if (key.enter || (key.chunk === 'l' && !key.ctrl && !key.meta && !key.shift)) {
        return switchTab(1, ctx.viewportRows)
      }
      const move = selectionKey(key)
      if (move !== undefined) {
        return moveSelection(move, ctx.scroll, ctx.viewportRows)
      }
      if (key.chunk === 'c' && !key.ctrl && !key.meta && !key.shift) {
        view.flash = undefined
        const row = selectedRow(view)
        if (row === undefined) {
          view.flash = 'No subagent selected'
          return { handled: true, spec: buildSpec() }
        }
        view.selectedId = row.childId
        return cancelSelected(row, controller.getSnapshot().sessionId)
      }
      return { handled: false }
    }
    // Transcript tab.
    if (key.chunk === 'b' || key.backspace || key.left) {
      return switchTab(0, ctx.viewportRows)
    }
    if (key.chunk === 'c' && !key.ctrl && !key.meta && !key.shift) {
      view.flash = undefined
      const row = selectedRow(view)
      if (row === undefined) {
        view.flash = 'No subagent selected'
        return { handled: true, spec: buildSpec() }
      }
      return cancelSelected(row, controller.getSnapshot().sessionId)
    }
    return { handled: false }
  }

  // When opening directly on Transcript (or with a selected child), load the transcript
  // immediately while the initial overlay paints the loading state.
  if (view.tab === 1) {
    const row = selectedRow(view)
    if (row !== undefined) {
      startTranscriptLoad(row)
    } else {
      view.external = false
      view.transcriptLoading = false
    }
  } else if (view.selectedId === undefined && view.rows.length > 0) {
    view.selectedId = view.rows[0]?.childId
  }
  controller.openOverlay(buildSpec())
}
