/** Convert persisted dsh session events into transcript items for resume replay. */
import { cleanToolOutput, diffsFromMeta, textFromBlocks } from './tools.js'
import { reasoningTitle } from '../ui/text.js'
import type { ImageMediaType } from './images.js'
import type { Item, SessionUsage, UserImageMeta } from './session.js'

export const COMPACTION_NOTICE = 'Context compacted · earlier turns summarized for the model'

export interface ReplayResult {
  items: Item[]
  title?: string
  turns: number
  hiddenTurns: number
  /** Cumulative usage of the replayed log's settled requests, when any carried usage. */
  sessionUsage?: SessionUsage
  /**
   * The prompt that started each completed turn, indexed by `turn - 1`: the first
   * user-authored `user/message` between the previous `turn/end` and this one, `''` when the
   * turn carried none (a native command's turn, or an empty turn).
   *
   * Indexed by the absolute `turn/end` ordinal — the same numbering checkpoints and
   * `/rewind` use — rather than by the replayed (meaningful) turns, and by turns rather
   * than by the flat list of user items, so a steered second message inside a turn never
   * shifts another turn's label (review B05).
   */
  turnPrompts: string[]
}

/**
 * How many turns a session log has completed: the number of `turn/end` events.
 *
 * This is the one turn counter `/rewind` uses — the live count increments on every
 * `turn/end`, and the log walk that finds a turn's fork point counts the same
 * events. `replayEvents`' `turns` is a different thing (turns with visible content,
 * for the transcript), so a log with an empty aborted turn replays as fewer turns
 * than it has `turn/end`s; seeding the count from the replay would make turn N
 * name two different boundaries.
 */
export function countTurnEnds(events: readonly unknown[]): number {
  let count = 0
  for (const event of events) {
    if (record(event)?.type === 'turn/end') count += 1
  }
  return count
}

function record(value: unknown): Record<string, any> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, any> : undefined
}

const IMAGE_MEDIA_TYPES: ReadonlySet<string> = new Set([
  'image/png', 'image/jpeg', 'image/webp', 'image/gif',
])

function imageMediaType(value: unknown): ImageMediaType | undefined {
  return typeof value === 'string' && IMAGE_MEDIA_TYPES.has(value) ? value as ImageMediaType : undefined
}

function base64ByteLength(value: unknown): number {
  if (typeof value !== 'string') return 0
  const padding = value.endsWith('==') ? 2 : value.endsWith('=') ? 1 : 0
  return Math.max(0, Math.floor((value.length * 3) / 4) - padding)
}

/** User-turn image metadata from a replayed `user/message` block list. */
function replayUserImages(content: unknown): UserImageMeta[] {
  if (!Array.isArray(content)) return []
  const images: UserImageMeta[] = []
  for (const raw of content) {
    const block = record(raw)
    if (block?.type !== 'image') continue
    const attachment = record(block.attachment)
    const source = attachment ?? block
    const mediaType = imageMediaType(source.mediaType ?? block.mimeType)
    if (mediaType === undefined) continue
    const rawBytes = source.bytes ?? block.bytes
    const bytes = typeof rawBytes === 'number' && Number.isFinite(rawBytes) && rawBytes >= 0
      ? Math.floor(rawBytes)
      : base64ByteLength(block.data)
    const rawLabel = source.name ?? block.name ?? source.label ?? block.label
    const label = typeof rawLabel === 'string' && rawLabel.trim().length > 0 ? rawLabel.trim() : undefined
    images.push({
      id: images.length + 1,
      mediaType,
      bytes,
      ...(label === undefined ? {} : { label }),
    })
  }
  return images
}

function replayUserText(content: unknown): string {
  if (typeof content === 'string') return content.trim()
  if (!Array.isArray(content)) return ''
  return content
    .map(raw => {
      const block = record(raw)
      return block?.type === 'text' ? String(block.text ?? '') : ''
    })
    .filter(text => text.length > 0)
    .join('\n')
    .trim()
}

/**
 * Classifies compaction events into attempts and decides, one event at a time, whether
 * that event is a compaction boundary: the model's history was replaced there, so what a
 * fork would replay of the target's turns is no longer the surface the checkpoint was
 * captured on — and the only event that may announce a completed compaction (review L01:
 * the notice and the replayed notice are gated on this).
 *
 * `compaction/summary` is the completed summary itself, and it belongs to the attempt
 * that wrote it: the attempt named by `data.compactionId`, or, when events carry no id,
 * the open `compaction/start`..`compaction/end` window. `compaction/end` closes one
 * attempt and is only a boundary when *that* attempt replaced history:
 * - `data.error` set marks an unsuccessful attempt — nothing was replaced, and a failed
 *   compaction leaves every turn's surface exactly as the checkpoint saw it.
 * - `data.turn === null` marks a standalone transaction between turns; only an attempt
 *   that wrote a `compaction/summary` of its own replaced a turn range. A prune-only
 *   standalone attempt after an earlier summary compaction replaced nothing, so it is
 *   not a boundary and must not be announced a second time or fail a replayable
 *   checkpoint (Round-3 R15: a log-wide "did any summary exist" flag classified it as
 *   one).
 */
export interface CompactionBoundaryTracker {
  /**
   * Feed the next session event in log order.
   *
   * @param event the session event to classify
   * @returns whether this event is a compaction boundary
   */
  observe(event: Record<string, any> | undefined): boolean
}

/** How many attempt ids a tracker remembers: a session's compaction attempts, far fewer. */
const MAX_TRACKED_COMPACTION_ATTEMPTS = 256

/**
 * A fresh {@link CompactionBoundaryTracker}: one per log walk (replay, the rewind boundary
 * check) and one for the live session event stream.
 */
export function createCompactionBoundaryTracker(): CompactionBoundaryTracker {
  /** Attempt ids whose attempt wrote a `compaction/summary`. */
  const summarised = new Set<string>()
  /** The attempt id of the open `compaction/start`..`compaction/end` window, when it names one. */
  let openId: string | undefined
  /** Whether the open attempt window wrote a summary without naming an attempt id. */
  let openSummarised = false
  const attemptId = (event: Record<string, any> | undefined): string | undefined => {
    const raw = (event?.data ?? {})?.compactionId
    return typeof raw === 'string' && raw.length > 0 ? raw : undefined
  }
  return {
    observe(event) {
      const type = event?.type
      if (type === 'compaction/start') {
        openId = attemptId(event)
        openSummarised = false
        return false
      }
      if (type === 'compaction/summary') {
        const id = attemptId(event) ?? openId
        if (id !== undefined) {
          summarised.add(id)
          // Bounded memory: a long session compacts many times.
          if (summarised.size > MAX_TRACKED_COMPACTION_ATTEMPTS) {
            const oldest = summarised.values().next().value
            if (oldest !== undefined) summarised.delete(oldest)
          }
        } else {
          openSummarised = true
        }
        return true
      }
      if (type !== 'compaction/end') return false
      const data = (event?.data ?? {}) as { error?: unknown; turn?: unknown }
      const id = attemptId(event) ?? openId
      const wroteSummary = (id !== undefined && summarised.has(id)) || openSummarised
      // The attempt is over: its window cannot vouch for a later standalone transaction.
      openId = undefined
      openSummarised = false
      if (Boolean(data.error)) return false
      if (data.turn === null && !wroteSummary) return false
      return true
    },
  }
}

/** What a resume's replay says about the session's absolute turn count. */
export interface TurnCountAuthority {
  /**
   * Whether `countTurnEnds(events)` is the session's real absolute turn count: the whole
   * log was read, so turn N names the same boundary dsh does.
   */
  authoritative: boolean
  /** Why the count is only a guess; absent when `authoritative` is true. */
  reason?: string
}

/** What a resume learned about the session log it replayed (or failed to). */
export interface TurnCountEvidence {
  /** The bridge served `session/history` at all (a stock bridge has no such method). */
  historyAvailable: boolean
  /** Why the history could not be replayed at all, when it could not. */
  replayError?: string
  /** Every history page arrived, so `events` reaches back to the session's first turn. */
  pagesComplete: boolean
  /** How many history events were actually replayed. */
  replayedEvents: number
  /** How many the bridge says the log holds, when it says so. */
  totalEvents?: number
}

/**
 * Whether a replayed suffix may be trusted as the session's absolute turn count
 * (review S07, re-audit H02).
 *
 * `countTurnEnds(events)` counts the `turn/end` events that were *replayed*. A stock
 * bridge replays nothing, a failed page leaves a suffix, and a log past the replay limit
 * leaves its oldest pages behind — in each case the count starts at whatever the suffix
 * happens to hold, so the next turn's checkpoint would be stored under a number that
 * already belongs to a different turn. Numbered checkpoint writes are skipped and a
 * numbered `/rewind` refuses until the count is authoritative.
 */
export function turnCountAuthority(evidence: TurnCountEvidence): TurnCountAuthority {
  if (!evidence.historyAvailable) {
    return {
      authoritative: false,
      reason: 'the session history is unavailable in this profile (stock bridge)',
    }
  }
  if (evidence.replayError !== undefined) {
    return {
      authoritative: false,
      reason: `the session history could not be replayed (${evidence.replayError})`,
    }
  }
  if (!evidence.pagesComplete) {
    return { authoritative: false, reason: 'the session history is longer than the replay limit' }
  }
  if (evidence.totalEvents !== undefined && evidence.replayedEvents < evidence.totalEvents) {
    return {
      authoritative: false,
      reason: `only ${evidence.replayedEvents} of ${evidence.totalEvents} history events were replayed`,
    }
  }
  return { authoritative: true }
}

interface TurnDraft { items: Item[]; startTime?: number }

/**
 * Whether a tool result that the harness reported as successful is really a failure.
 *
 * The core has no idea which tool names belong to a profile's own tools (Flare's
 * scout/audit/modify workers report `success: false` inside a text envelope): the
 * active profile answers through `ProfileExtension.tools.isToolResultFailure`.
 */
export type ToolResultFailure = (name: string, output: string) => boolean

export function replayEvents(
  events: unknown[],
  nextId: () => number,
  maxTurns: number = Number.POSITIVE_INFINITY,
  isToolResultFailure?: ToolResultFailure,
): ReplayResult {
  const turns: TurnDraft[] = []
  let current: TurnDraft | undefined
  let explicitTitle: string | undefined
  let firstPrompt: string | undefined
  let compacted = false
  // Which compaction attempt each `compaction/summary` belongs to: a standalone
  // (`turn: null`) `compaction/end` only replaced history when its OWN attempt wrote a
  // summary (review L01, Round-3 R15).
  const compactionEvents = createCompactionBoundaryTracker()
  let sessionUsage: SessionUsage | undefined
  /** The prompt that started the turn now being replayed (its first user message). */
  let pendingTurnPrompt: string | undefined
  /** Completed turns seen so far: the absolute turn number of the next `turn/end`. */
  let turnEnds = 0
  /** Per completed turn (index = `turn - 1`): the prompt that started it, `''` when none. */
  const turnPrompts: string[] = []
  const countUsage = (raw: unknown): void => {
    const usage = record(raw)
    if (usage === undefined) return
    const fresh = typeof usage.inputTokens === 'number' ? usage.inputTokens : undefined
    const cached = typeof usage.cacheReadTokens === 'number' ? usage.cacheReadTokens : undefined
    const output = typeof usage.outputTokens === 'number' ? usage.outputTokens : undefined
    if (fresh === undefined && cached === undefined && output === undefined) return
    const base = sessionUsage ?? { requests: 0, freshInputTokens: 0, cacheReadTokens: 0, outputTokens: 0 }
    sessionUsage = {
      requests: base.requests + 1,
      freshInputTokens: base.freshInputTokens + (fresh ?? 0),
      cacheReadTokens: base.cacheReadTokens + (cached ?? 0),
      outputTokens: base.outputTokens + (output ?? 0),
    }
  }
  const ensureTurn = (time?: number): TurnDraft => {
    if (current === undefined) {
      current = { items: [], ...(time === undefined ? {} : { startTime: time }) }
      turns.push(current)
    }
    return current
  }
  for (const raw of events) {
    const event = record(raw)
    if (event === undefined) continue
    const type = typeof event.type === 'string' ? event.type : ''
    const data = record(event.data) ?? {}
    const time = typeof event.time === 'number' ? event.time : undefined
    switch (type) {
      case 'session/title': {
        const title = typeof data.title === 'string' ? data.title.trim() : ''
        // The LATEST non-empty title wins, not the first: a session can be renamed, and
        // `/fork [name]` appends its title to the forked log — keeping the first title
        // would resurrect the old name after a rename or a named fork.
        if (title.length > 0) explicitTitle = title
        break
      }
      case 'turn/start': {
        current = { items: [], ...(time === undefined ? {} : { startTime: time }) }
        turns.push(current)
        break
      }
      case 'turn/end': {
        const turn = ensureTurn(time)
        // Number the turn by its `turn/end` ordinal — the same count `countTurnEnds` and
        // the checkpoints use — so the per-turn prompt map survives turns with no content.
        turnEnds += 1
        turnPrompts[turnEnds - 1] = pendingTurnPrompt ?? ''
        pendingTurnPrompt = undefined
        const rawReason = data.reason
        const kind = typeof rawReason === 'string' ? rawReason : String(rawReason?.kind ?? 'ended')
        const why = typeof rawReason === 'object' && rawReason !== null && rawReason.reason !== undefined
          ? String(typeof rawReason.reason === 'string' ? rawReason.reason : rawReason.reason?.kind ?? '')
          : undefined
        const outcome = kind === 'completed' ? 'completed' : kind === 'aborted' ? 'interrupted' : kind
        const durationMs = time !== undefined && turn.startTime !== undefined ? Math.max(0, time - turn.startTime) : undefined
        if (compacted) {
          turn.items.push({ id: nextId(), kind: 'notice', text: COMPACTION_NOTICE, style: 'dim' })
          compacted = false
        }
        turn.items.push({
          id: nextId(), kind: 'turn-end', outcome,
          ...(why === undefined || why.length === 0 ? {} : { reason: why }),
          ...(durationMs === undefined ? {} : { durationMs }),
        })
        current = undefined
        break
      }
      case 'user/message': {
        const source = record(data.source)
        const sourceKind = typeof source?.kind === 'string' ? source.kind : 'user'
        if (sourceKind !== 'user') break
        const text = replayUserText(data.content)
        const images = replayUserImages(data.content)
        if (text.length > 0 || images.length > 0) {
          if (firstPrompt === undefined && text.length > 0) firstPrompt = text.replace(/\s+/g, ' ').slice(0, 80)
          // The turn's label is its FIRST user message: a steered follow-up inside the same
          // turn stays a message of that turn instead of renaming it (review B05).
          if (pendingTurnPrompt === undefined) pendingTurnPrompt = text.length > 0 ? text : (images[0]?.label ?? '')
          const turn = ensureTurn(time)
          const userTime = time !== undefined && Number.isFinite(time) ? time : turn.startTime
          turn.items.push({
            id: nextId(),
            kind: 'user',
            text,
            ...(images.length > 0 ? { images } : {}),
            ...(userTime !== undefined && Number.isFinite(userTime) ? { startedAt: userTime } : {}),
          })
          if (compacted) {
            turn.items.push({ id: nextId(), kind: 'notice', text: COMPACTION_NOTICE, style: 'dim' })
            compacted = false
          }
        }
        break
      }
      case 'compaction/start':
      case 'compaction/summary': {
        // Fed to the tracker so a later `compaction/end` knows whether its OWN attempt
        // wrote a summary (Round-3 R15); neither event announces anything by itself.
        compactionEvents.observe(event)
        break
      }
      case 'compaction/end': {
        // Only an attempt that actually replaced history is announced: a failed
        // compaction (`data.error`) or a prune-only standalone transaction left every
        // turn exactly as it was, so the transcript must not claim a compaction
        // (review L01).
        if (compactionEvents.observe(event)) compacted = true
        break
      }
      case 'assistant/message': {
        // Counted before the empty-content bail-out: a tool-call-only step still spent a
        // request (and still reported its usage).
        countUsage(data.usage)
        const message = record(data.message) ?? {}
        const blocks = Array.isArray(message.content)
          ? message.content.map(block => record(block)).filter((block): block is Record<string, any> => block !== undefined)
          : []
        const reasoning = blocks.filter(block => block.type === 'reasoning').map(block => String(block.text ?? block.thinking ?? '')).join('')
        const text = blocks.filter(block => block.type === 'text').map(block => String(block.text ?? '')).join('')
        if (reasoning.trim().length === 0 && text.trim().length === 0) break
        const turn = ensureTurn(time)
        if (reasoning.trim().length > 0) {
          const { title, body } = reasoningTitle(reasoning)
          turn.items.push({ id: nextId(), kind: 'reasoning', title, body, text: reasoning })
        }
        if (text.trim().length > 0) turn.items.push({ id: nextId(), kind: 'assistant', text })
        break
      }
      case 'tool/call': {
        ensureTurn(time).items.push({
          id: nextId(), kind: 'tool-call',
          callId: String(data.callId ?? ''), name: String(data.name ?? 'tool'), args: String(data.arguments ?? ''),
          startedAt: time ?? 0,
        })
        break
      }
      case 'tool/result': {
        const message = record(data.message) ?? {}
        const callId = String(message.toolCallId ?? data.callId ?? '')
        const turn = ensureTurn(time)
        let name = 'tool'
        let startedAt: number | undefined
        for (let index = turn.items.length - 1; index >= 0; index--) {
          const item = turn.items[index]
          if (item?.kind === 'tool-call' && (callId === '' || item.callId === callId)) {
            name = item.name
            startedAt = item.startedAt
            break
          }
        }
        const output = cleanToolOutput(textFromBlocks(message.content))
        const failed = data.error !== undefined || message.isError === true
          || isToolResultFailure?.(name, output) === true
        const diffs = diffsFromMeta(data.meta)
        const errorText = data.error === undefined ? undefined : String(data.error?.reason ?? data.error?.code ?? 'failed')
        turn.items.push({
          id: nextId(), kind: 'tool-result', callId, name,
          status: failed ? 'error' : 'ok',
          output,
          ...(diffs === undefined ? {} : { diffs }),
          ...(startedAt === undefined || time === undefined ? {} : { durationMs: Math.max(0, time - startedAt) }),
          ...(errorText === undefined ? {} : { errorText }),
          ...(data.meta === undefined ? {} : { meta: data.meta }),
        })
        break
      }
      default:
        break
    }
  }
  const meaningful = turns.filter(turn => turn.items.some(item => item.kind !== 'turn-end'))
  const hiddenTurns = Math.max(0, meaningful.length - maxTurns)
  const kept = meaningful.slice(hiddenTurns)
  const title = explicitTitle ?? firstPrompt
  return {
    items: kept.flatMap(turn => turn.items),
    ...(title === undefined ? {} : { title }),
    turns: kept.length,
    hiddenTurns,
    turnPrompts,
    ...(sessionUsage === undefined ? {} : { sessionUsage }),
  }
}
