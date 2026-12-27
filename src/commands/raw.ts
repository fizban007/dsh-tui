import { randomUUID } from 'node:crypto'
import { BRIDGE_METHODS } from '../core/bridge-contract.js'
import { connect } from '../dsh/connection.js'
import type { ConnectionMode } from '../dsh/connection.js'
import type { ConfigOverrides, ResolvedProfile } from '../types.js'

export interface RawOptions {
  profile: ResolvedProfile
  mode: ConnectionMode
  bridgePath?: string
  configOverrides?: ConfigOverrides
  /** Extra writable roots (`--add-dir`) merged into the overlay's sandbox policy. */
  additionalWritableRoots?: readonly string[]
  /** Generation budget forwarded to `initialize` (`--max-tokens`). */
  maxTokens?: number
  prompt: string
  json: boolean
  yes: boolean
  /**
   * Treat a token-limited answer (`length` / `max-tokens`) as success. Off by default:
   * a truncated answer is an incomplete outcome for shell automation unless the caller
   * opts in explicitly.
   */
  allowTruncated?: boolean
}

/**
 * Finish reasons that mean the turn produced its complete answer. The bridge reports
 * dsh's own `turn/end` reason kinds (`completed`, `max-tokens`, `aborted`, …); a stock
 * or third-party server reports the provider's spelling (`stop`, `length`, …), so both
 * vocabularies are understood.
 */
const COMPLETE_FINISH_REASONS = new Set(['completed', 'stop', 'end_turn', 'end-turn', 'stop_sequence'])

/** Finish reasons that mean the answer was cut short by its output-token budget. */
const TRUNCATED_FINISH_REASONS = new Set([
  'length', 'max_tokens', 'max-tokens', 'maxtokens', 'max_output_tokens', 'max-output-tokens',
  'content_filter', 'content-filter',
])

function normalizedFinish(finishReason: string | undefined): string {
  return typeof finishReason === 'string' ? finishReason.trim().toLowerCase() : ''
}

/** Whether `finishReason` names a complete answer. */
export function rawFinishIsComplete(finishReason: string | undefined): boolean {
  return COMPLETE_FINISH_REASONS.has(normalizedFinish(finishReason))
}

/** Whether `finishReason` names an answer cut short by the output-token budget. */
export function rawFinishIsTruncated(finishReason: string | undefined): boolean {
  return TRUNCATED_FINISH_REASONS.has(normalizedFinish(finishReason))
}

export interface RawOutcome {
  finishReason?: string
  /** How the child died, when it exited before the turn completed. */
  exited?: string
  interrupted?: boolean
  allowTruncated?: boolean
}

/**
 * The exit code for one settled `dst raw` query.
 *
 * 0 is reserved for a complete answer: an interrupted run, a child that exited before the
 * turn completed, and any incomplete finish reason (`length` / `max-tokens`, `aborted`,
 * `interrupted`, `blocked`, `error`, an unknown or missing reason) are nonzero so shell
 * automation never mistakes truncated output for success. `allowTruncated` (the
 * `--allow-truncated` flag) opts a token-limited answer back into 0; a child exit and an
 * interrupt still fail.
 */
export function rawExitCode(outcome: RawOutcome): number {
  if (outcome.interrupted === true || outcome.exited !== undefined) return 1
  if (rawFinishIsComplete(outcome.finishReason)) return 0
  if (outcome.allowTruncated === true && rawFinishIsTruncated(outcome.finishReason)) return 0
  return 1
}

/** One line describing why a settled run is exiting nonzero, for the stderr notice. */
function incompleteReason(finishReason: string | undefined, allowTruncated: boolean): string {
  if (rawFinishIsTruncated(finishReason)) {
    return `raw: the answer was truncated (finish=${String(finishReason)})${allowTruncated ? '' : ' — pass --allow-truncated to treat it as success'}`
  }
  if (finishReason === undefined || finishReason.length === 0) {
    return 'raw: the turn ended without a finish reason — the answer may be incomplete'
  }
  return `raw: the turn ended incomplete (finish=${finishReason})`
}

function preview(value: string, limit = 140): string {
  const flat = value.replace(/\s+/g, ' ').trim()
  return flat.length > limit ? `${flat.slice(0, limit)}…` : flat
}

function describeEvent(event: Record<string, any>): string {
  const data = (event.data ?? {}) as Record<string, any>
  switch (event.type) {
    case 'assistant/message': {
      const blocks = (data.message?.content ?? []) as Array<Record<string, any>>
      const parts = blocks.map(block => {
        if (block.type === 'text') return `text(${String(block.text ?? '').length})`
        if (block.type === 'reasoning') return `reasoning(${String(block.thinking ?? block.text ?? '').length})`
        if (block.type === 'tool-call') return `tool-call(${String(block.name)})`
        return String(block.type)
      })
      const usage = data.usage === undefined ? '' : ` usage=${JSON.stringify(data.usage)}`
      return ` ${parts.join(', ')}${usage}${data.interrupted === true ? ' interrupted' : ''}`
    }
    case 'tool/call':
      return ` ${String(data.name)} ${preview(String(data.arguments ?? ''), 100)}`
    case 'tool/result':
      return ` ${data.error !== undefined ? `ERROR ${String(data.error.reason ?? data.error.code)}` : 'ok'} ${preview(JSON.stringify(data.message?.content ?? ''), 100)}`
    case 'turn/start':
      return ` turn=${String(data.turn)}`
    case 'turn/end':
      return ` turn=${String(data.turn)} reason=${String(typeof data.reason === 'string' ? data.reason : data.reason?.kind)}`
    case 'user/message':
      return ` ${preview(JSON.stringify(data.content ?? ''), 100)}`
    default:
      return ''
  }
}

function summarize(method: string, params: Record<string, any>): string {
  if (method === 'session.event') {
    const event = (params.event ?? {}) as Record<string, any>
    return `[event ${String(event.seq ?? '').padStart(4)}] ${String(event.type)}${describeEvent(event)}`
  }
  if (method === 'session.status') return `[status] ${String(params.sessionId).slice(0, 8)} ${String(params.status)}`
  if (method === 'session.query.completed') {
    return `[query.completed] finish=${String(params.finishReason)} ${preview(String(params.finalResponse ?? ''), 160)}`
  }
  return `[${method}] ${preview(JSON.stringify(params), 160)}`
}

export async function runRaw(options: RawOptions): Promise<number> {
  let connection
  try {
    connection = await connect({
      profile: options.profile,
      mode: options.mode,
      ...(options.bridgePath === undefined ? {} : { bridgePath: options.bridgePath }),
      ...(options.configOverrides === undefined ? {} : { configOverrides: options.configOverrides }),
      ...(options.additionalWritableRoots === undefined ? {} : { additionalWritableRoots: options.additionalWritableRoots }),
      ...(options.maxTokens === undefined ? {} : { maxTokens: options.maxTokens }),
    })
  } catch (error) {
    console.error(`raw failed: ${error instanceof Error ? error.message : String(error)}`)
    return 1
  }
  const sessionId = randomUUID()
  const done = Promise.withResolvers<{ finishReason?: string; finalResponse?: string; exited?: string }>()
  let settled = false
  /** Resolve the completion exactly once, whichever signal gets there first. */
  const settle = (value: { finishReason?: string; finalResponse?: string; exited?: string }): void => {
    if (settled) return
    settled = true
    done.resolve(value)
  }
  let sawRunning = false
  let lastText = ''
  let lastReason: string | undefined

  connection.client.onNotification((method, params) => {
    const p = (params ?? {}) as Record<string, any>
    if (options.json) console.log(JSON.stringify({ method, params: p }))
    else console.log(summarize(method, p))
    if (method === 'session.event' && p.sessionId === sessionId) {
      const event = (p.event ?? {}) as Record<string, any>
      const data = (event.data ?? {}) as Record<string, any>
      if (event.type === 'assistant/message') {
        const blocks = (data.message?.content ?? []) as Array<Record<string, any>>
        const text = blocks.filter(block => block.type === 'text').map(block => String(block.text ?? '')).join('')
        if (text.length > 0) lastText = text
      }
      if (event.type === 'turn/end') {
        lastReason = typeof data.reason === 'string' ? data.reason : data.reason?.kind
      }
    }
    if (method === 'session.query.completed' && p.sessionId === sessionId) {
      settle({ ...p, finalResponse: p.finalResponse ?? lastText, finishReason: p.finishReason ?? lastReason })
    }
    if (method === 'session.status' && p.sessionId === sessionId) {
      if (p.status === 'running') sawRunning = true
      if (p.status === 'idle' && sawRunning) settle({ finalResponse: lastText, finishReason: lastReason })
    }
  })

  // A child that dies after acknowledging the query (or before any completion
  // notification) would otherwise leave `done.promise` unsettled forever: the
  // top-level await never settles, node exits 13 and the overlay is left behind.
  // Settle on exit so the turn always resolves and the close below always runs.
  connection.onExit((exit) => {
    const how = exit.signal !== null ? `signal ${exit.signal}` : `code ${exit.code ?? '?'}`
    settle({ finalResponse: lastText, finishReason: 'error', exited: how })
  })

  connection.client.onRequest(async (method, params) => {
    const p = (params ?? {}) as Record<string, any>
    if (method === 'approval/request') {
      if (!options.json) console.log(`[approval] ${String(p.toolName ?? '?')} ${p.reason === undefined ? '' : `— ${String(p.reason)}`}`)
      return { outcome: options.yes ? 'allowed-once' : 'rejected' }
    }
    if (method === 'user-question/ask') {
      if (!options.json) console.log(`[question] ${preview(JSON.stringify(p.questions ?? []), 300)}`)
      return { cancelled: true }
    }
    throw new Error(`unhandled server request ${method}`)
  })

  let interrupted = false
  const onSigint = (): void => {
    interrupted = true
    void connection.client.request(BRIDGE_METHODS.sessionCancel, { sessionId }, { signal: AbortSignal.timeout(1500) })
      .catch(() => { connection.child.kill('SIGTERM') })
  }
  process.once('SIGINT', onSigint)

  try {
    const receipt = await connection.client.request('session/query', {
      sessionId,
      contentBlocks: [{ type: 'text', text: options.prompt }],
    })
    if (!options.json) console.log(`[query] ${preview(JSON.stringify(receipt), 200)}`)
    const completed = await done.promise
    if (completed.exited !== undefined && !options.json) {
      console.error(`raw failed: dsh child exited (${completed.exited}) before the turn completed`)
    }
    if (!options.json) {
      console.log(`[completed] finish=${String(completed.finishReason ?? 'unknown')}`)
      if (typeof completed.finalResponse === 'string' && completed.finalResponse.length > 0) {
        console.log(completed.finalResponse)
      }
    }
    // Exit 0 only for a complete answer (see `rawExitCode`): a truncated or otherwise
    // incomplete turn is a failure for shell automation unless `--allow-truncated` opts a
    // token-limited answer back in.
    const allowTruncated = options.allowTruncated === true
    const exitCode = rawExitCode({
      ...(completed.finishReason === undefined ? {} : { finishReason: completed.finishReason }),
      ...(completed.exited === undefined ? {} : { exited: completed.exited }),
      interrupted,
      allowTruncated,
    })
    if (exitCode !== 0 && completed.exited === undefined && !options.json) {
      console.error(incompleteReason(completed.finishReason, allowTruncated))
    }
    return exitCode
  } catch (error) {
    if (error instanceof Error && error.message === 'aborted') return 130
    console.error(`raw failed: ${error instanceof Error ? error.message : String(error)}`)
    console.error(`diagnostics:\n${connection.diagnostics().slice(0, 8).join('\n')}`)
    return 1
  } finally {
    // Always: drop the SIGINT listener and shut the connection down, so the
    // overlay temp dir is removed however the turn ended (completion, error,
    // interrupt, or a child that died mid-query).
    process.off('SIGINT', onSigint)
    await connection.close().catch(() => { /* already gone */ })
  }
}
