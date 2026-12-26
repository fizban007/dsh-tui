import { randomUUID } from 'node:crypto'
import { readFileSync, statSync } from 'node:fs'
import { basename } from 'node:path'
import { BRIDGE_METHODS, BRIDGE_STREAM_NOTIFICATION } from '../core/bridge-contract.js'
import { effectiveSecretValues, redactSecrets } from '../core/redact.js'
import { connect } from '../dsh/connection.js'
import type { Connection, ConnectionMode } from '../dsh/connection.js'
import type { ConfigOverrides, ResolvedTarget } from '../types.js'
import { rawFinishIsComplete, rawFinishIsTruncated } from './raw.js'

/**
 * `dst exec` — the headless one-shot runner.
 *
 * Unlike `dst raw` (the low-level JSON-RPC protocol debugger, which prints diagnostic lines
 * to stdout and ignores `--resume`/`-c`), `dst exec` is built for scripts and CI:
 *
 * - stdout carries ONLY the final assistant answer (trailing newline when non-empty, nothing
 *   when empty); every diagnostic, warning, denial notice and error goes to stderr, redacted
 *   through `src/core/redact.ts`, and stderr stays quiet on a clean success unless `--verbose`
 *   or `--show-thinking` asks for streaming progress;
 * - the prompt comes from positional words, piped stdin, an explicit standalone `-`, or
 *   `--prompt-file <path>`, and empty input is a usage error (exit 2) raised before `dsh` is
 *   ever spawned;
 * - images (`--image <path>`, repeatable) are read once, validated by magic bytes against
 *   the four raster MIME types the SDK server accepts (`image/png`, `image/jpeg`,
 *   `image/webp`, `image/gif`) under a bounded size cap, and sent as inline base64
 *   `SdkEncodedImageBlock`s beside the text block;
 * - session continuity: `--resume <id>` resumes that session, `-c`/`--continue` picks the
 *   most recently active session for the canonical workspace cwd via `session/list`;
 *   `--permission <preset>` is applied through `session/resume`'s `permissionMode` on a
 *   resumed session and through the capability-gated `session/set-permission` bridge verb on
 *   a fresh one, before prompt 1;
 * - the turn is settled with `session/wait` (so in-process subagents finish and unrecovered
 *   agent failures surface) and falls back to notification-driven settlement for servers
 *   that do not implement it;
 * - approvals are fail-closed: without `--yes` every `approval/request` is answered
 *   `rejected`, counted, and a turn that finishes politely after a denial still exits 1 with
 *   `unsafe action denied (pass --yes or --allow-unsafe to allow automatically)` unless
 *   `--allow-denied` was given. Flare worker safety denials — reported in tool results or
 *   worker-progress notices as `unsafe action denied` — are detected the same way, without
 *   importing anything from a profile;
 * - `SIGINT`/`SIGTERM`/`SIGHUP` cancel the turn with a bounded grace period and exit 130 /
 *   143 / 129; `--timeout <duration>` cancels and exits 124; `--allow-truncated` matches
 *   `dst raw` (exit 0 only for a complete finish reason unless opted in).
 */

/** One validated inline image block, in the shape `session/query` `contentBlocks` accepts. */
export interface ExecImageBlock {
  type: 'image'
  data: string
  mimeType: ExecImageMime
  name: string
}

export type ExecImageMime = 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif'

/**
 * Size cap for one `--image` file (16 MiB): the same ceiling the Flare worker applies to
 * image pins by default (`capabilities.max_image_bytes`). An oversized file is a usage error
 * (exit 2) raised before `dsh` spawns, never a silent downgrade.
 */
export const MAX_EXEC_IMAGE_BYTES = 16 * 1024 * 1024

/** A CLI usage / input problem: `main` reports it on stderr and exits 2 without spawning `dsh`. */
export class ExecUsageError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ExecUsageError'
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** One flat line for a stderr notice, clipped to `limit` characters. */
function preview(value: string, limit = 140): string {
  const flat = String(value ?? '').replace(/\s+/g, ' ').trim()
  return flat.length > limit ? `${flat.slice(0, limit)}…` : flat
}

// ---- images ------------------------------------------------------------------------------------ //

const PNG_MAGIC = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] as const

function startsWithBytes(bytes: Uint8Array, expected: readonly number[], offset = 0): boolean {
  if (bytes.length < offset + expected.length) return false
  for (let index = 0; index < expected.length; index += 1) {
    if (bytes[offset + index] !== expected[index]) return false
  }
  return true
}

/**
 * The raster MIME type the file's own magic bytes prove, or `undefined` when they name none
 * of the four types the SDK content-block admission accepts.
 *
 * The extension is never trusted: a `.png` full of HTML is rejected (fail closed, exit 2)
 * rather than sent to the server to fail admission mid-turn.
 */
export function detectImageMimeType(bytes: Uint8Array): ExecImageMime | undefined {
  if (startsWithBytes(bytes, PNG_MAGIC)) return 'image/png'
  if (startsWithBytes(bytes, [0xff, 0xd8, 0xff])) return 'image/jpeg'
  // GIF87a / GIF89a
  if (startsWithBytes(bytes, [0x47, 0x49, 0x46, 0x38])
    && (bytes[4] === 0x37 || bytes[4] === 0x39) && bytes[5] === 0x61) return 'image/gif'
  // RIFF....WEBP
  if (startsWithBytes(bytes, [0x52, 0x49, 0x46, 0x46])
    && startsWithBytes(bytes, [0x57, 0x45, 0x42, 0x50], 8)) return 'image/webp'
  return undefined
}

/** Read and validate one `--image` file into an inline base64 content block. */
export function loadExecImage(filePath: string): ExecImageBlock {
  const shown = JSON.stringify(filePath)
  let stats
  try {
    stats = statSync(filePath)
  } catch (error) {
    throw new ExecUsageError(`--image ${shown}: ${errorMessage(error)}`)
  }
  if (!stats.isFile()) throw new ExecUsageError(`--image ${shown} is not a regular file`)
  if (stats.size === 0) throw new ExecUsageError(`--image ${shown} is empty`)
  if (stats.size > MAX_EXEC_IMAGE_BYTES) {
    throw new ExecUsageError(`--image ${shown} is ${stats.size} bytes (limit ${MAX_EXEC_IMAGE_BYTES})`)
  }
  let bytes: Buffer
  try {
    bytes = readFileSync(filePath)
  } catch (error) {
    throw new ExecUsageError(`--image ${shown}: ${errorMessage(error)}`)
  }
  const mimeType = detectImageMimeType(bytes)
  if (mimeType === undefined) {
    throw new ExecUsageError(`--image ${shown} is not a PNG, JPEG, WebP or GIF image (magic bytes did not match)`)
  }
  return { type: 'image', data: bytes.toString('base64'), mimeType, name: basename(filePath) }
}

/** Validate every `--image` path, in the order given. */
export function loadExecImages(paths: readonly string[]): ExecImageBlock[] {
  return paths.map(path => loadExecImage(path))
}

// ---- prompt & timeout input -------------------------------------------------------------------- //

/** Drain a readable stream (stdin) to a UTF-8 string. */
export async function readStdinText(stream: NodeJS.ReadStream = process.stdin): Promise<string> {
  return await new Promise<string>((resolve, reject) => {
    let text = ''
    stream.setEncoding('utf8')
    const onData = (chunk: string | Buffer): void => { text += typeof chunk === 'string' ? chunk : chunk.toString('utf8') }
    const onEnd = (): void => { cleanup(); resolve(text) }
    const onError = (error: Error): void => { cleanup(); reject(error) }
    const cleanup = (): void => {
      stream.off('data', onData)
      stream.off('end', onEnd)
      stream.off('error', onError)
      stream.pause()
    }
    stream.on('data', onData)
    stream.on('end', onEnd)
    stream.on('error', onError)
    stream.resume()
  })
}

export interface ExecPromptInput {
  /** Positional words after the `exec` subcommand. */
  words: readonly string[]
  /** `--prompt-file <path>`: the prompt is that file's contents. */
  promptFile?: string
  /** Whether stdin is an interactive terminal (nothing piped). */
  stdinTty: boolean
  /** Reads all of stdin when a stdin source is selected. */
  readStdin: () => Promise<string>
  /** Reads a prompt file; injectable for tests. */
  readFile?: (filePath: string) => string
}

/**
 * Resolve the one prompt text for an `exec` run.
 *
 * Sources, in precedence order: `--prompt-file <path>`, an explicit standalone `-` (stdin
 * verbatim), positional words joined by single spaces, piped stdin when no positional word
 * was given and stdin is not a TTY (one trailing newline run stripped, as a shell heredoc
 * leaves it). Every other combination — a prompt file beside positional words, words beside
 * `-`, an empty file, empty stdin, a blank prompt on a TTY — is a usage error.
 */
export async function resolveExecPrompt(input: ExecPromptInput): Promise<string> {
  const words = [...input.words]
  if (input.promptFile !== undefined) {
    if (words.length > 0) throw new ExecUsageError('choose either --prompt-file or positional prompt words')
    const read = input.readFile ?? ((filePath: string): string => readFileSync(filePath, 'utf8'))
    let content: string
    try {
      content = read(input.promptFile)
    } catch (error) {
      throw new ExecUsageError(`--prompt-file ${JSON.stringify(input.promptFile)}: ${errorMessage(error)}`)
    }
    if (content.trim().length === 0) throw new ExecUsageError(`--prompt-file ${JSON.stringify(input.promptFile)} is empty`)
    return content
  }
  if (words[0] === '-') {
    if (words.length > 1) throw new ExecUsageError('exec "-" reads the prompt from stdin: put no prompt words beside it')
    let stdin: string
    try {
      stdin = await input.readStdin()
    } catch (error) {
      throw new ExecUsageError(`exec: cannot read stdin: ${errorMessage(error)}`)
    }
    if (stdin.trim().length === 0) throw new ExecUsageError('exec: stdin was empty')
    // Verbatim: `-` is the caller saying "this is the prompt, exactly".
    return stdin
  }
  if (words.length > 0) {
    const prompt = words.join(' ')
    if (prompt.trim().length === 0) throw new ExecUsageError('exec needs a non-empty prompt')
    return prompt
  }
  if (!input.stdinTty) {
    let stdin: string
    try {
      stdin = await input.readStdin()
    } catch (error) {
      throw new ExecUsageError(`exec: cannot read stdin: ${errorMessage(error)}`)
    }
    const prompt = stdin.replace(/[\r\n]+$/, '')
    if (prompt.trim().length === 0) throw new ExecUsageError('exec: stdin was empty')
    return prompt
  }
  throw new ExecUsageError('exec needs a prompt: pass prompt words, pipe stdin, use "-", or --prompt-file <path>')
}

/**
 * Parse a `--timeout` duration into milliseconds: `5000ms`, `30s`, `2m`, `1h`, or a plain
 * number of seconds (GNU `timeout`'s convention). Zero, negative and unparseable values are
 * usage errors raised before `dsh` spawns.
 */
export function parseExecTimeout(raw: string): number {
  const trimmed = String(raw ?? '').trim().toLowerCase()
  const match = /^(\d+(?:\.\d+)?)(ms|s|m|h)?$/.exec(trimmed)
  if (match === null) {
    throw new ExecUsageError(`--timeout needs a duration like 30s, 2m, 5000ms or 30 (got ${JSON.stringify(String(raw ?? ''))})`)
  }
  const value = Number(match[1])
  const unit = match[2] ?? 's'
  const factor = unit === 'ms' ? 1 : unit === 's' ? 1000 : unit === 'm' ? 60_000 : 3_600_000
  const ms = Math.round(value * factor)
  if (!Number.isFinite(ms) || ms <= 0) {
    throw new ExecUsageError(`--timeout needs a positive duration (got ${JSON.stringify(String(raw ?? ''))})`)
  }
  return ms
}

/** Validate a `--permission <preset>` value: a non-empty name. */
export function parseExecPermission(raw: string): string {
  const preset = String(raw ?? '').trim()
  if (preset.length === 0) throw new ExecUsageError('--permission needs a preset name (e.g. read-only, workspace-write, danger-full-access)')
  return preset
}

// ---- connection errors ------------------------------------------------------------------------- //

/** JSON-RPC "method not found" (`-32601`) or a message that names an unknown method. */
export function isUnknownMethodError(error: unknown): boolean {
  if (error === null || typeof error !== 'object') return false
  const code = (error as { code?: unknown }).code
  if (code === -32601) return true
  const message = typeof (error as { message?: unknown }).message === 'string'
    ? String((error as { message: string }).message)
    : errorMessage(error)
  return /unknown .*(method|verb)|method not found|unknown method|not supported method|unsupported method/i.test(message)
}

function signalExitCode(signal: NodeJS.Signals): number {
  if (signal === 'SIGINT') return 130
  if (signal === 'SIGHUP') return 129
  return 143
}

function delay(ms: number): Promise<void> {
  return new Promise(resolve => { setTimeout(resolve, ms) })
}

// ---- runExec ------------------------------------------------------------------------------------ //

/** What a denial in the transcript looks like, from the Flare worker or any other tool. */
const UNSAFE_ACTION_DENIED = /unsafe action denied/i

export interface ExecOptions {
  target: ResolvedTarget
  mode: ConnectionMode
  bridgePath?: string
  configOverrides?: ConfigOverrides
  additionalWritableRoots?: readonly string[]
  maxTokens?: number
  /** The resolved, non-blank prompt text (`resolveExecPrompt`). */
  prompt: string
  /** Validated inline image blocks (`loadExecImages`). */
  images?: readonly ExecImageBlock[]
  /** Resume this session id through `session/resume`. */
  resumeId?: string
  /** `-c` / `--continue`: resume the most recent session for the target cwd. */
  continueLatest?: boolean
  /** `--permission <preset>`: applied before prompt 1 on fresh and resumed sessions alike. */
  permission?: string
  /** `--yes`: auto-approve SDK `approval/request`s with `allowed-once`. */
  yes?: boolean
  /** `--allow-denied`: a denied approval no longer fails a completed turn. */
  allowDenied?: boolean
  /** `--allow-truncated`: treat a token-limited answer as success (same as `dst raw`). */
  allowTruncated?: boolean
  /** `--verbose`: stream tool/reasoning progress lines to stderr. */
  verbose?: boolean
  /** `--show-thinking`: stream reasoning deltas to stderr. */
  showThinking?: boolean
  /** `--print-session-id`: write `session_id: <id>` to stderr. */
  printSessionId?: boolean
  /** `--timeout` in milliseconds; the turn is cancelled with exit 124 when it elapses. */
  timeoutMs?: number
  /** Test seam: replaces `connect()` with a scripted fake connection. */
  connect?: typeof connect
  /** Test seam: replaces the stdout writer. */
  writeOut?: (text: string) => void
}

/** What one finished `exec` turn reported, for the exit-code decision. */
interface ExecTurnState {
  lastText: string
  streamedText: string
  sawAssistantMessage: boolean
  lastReason: string | undefined
  completed: { finishReason?: string; finalResponse?: string } | undefined
}

function reasonKind(reason: unknown): string | undefined {
  if (typeof reason === 'string') return reason
  if (reason !== null && typeof reason === 'object') {
    const kind = (reason as { kind?: unknown }).kind
    if (typeof kind === 'string') return kind
  }
  return undefined
}

/** The visible text of a `tool/result` event: message blocks plus any error payload. */
function toolResultText(data: Record<string, any>): string {
  const parts: string[] = []
  if (data.error !== undefined) {
    parts.push(typeof data.error === 'string' ? data.error : JSON.stringify(data.error))
  }
  const blocks = Array.isArray(data.message?.content) ? data.message.content as Array<Record<string, any>> : []
  for (const block of blocks) {
    if (block?.type === 'text') parts.push(String(block.text ?? ''))
  }
  if (parts.length === 0 && typeof data.text === 'string') parts.push(data.text)
  return parts.join(' ')
}

/**
 * Run one headless turn and return the process exit code.
 *
 * Exit codes: `0` complete success, `1` runtime / turn / denial / incomplete error, `124`
 * timeout, `129` SIGHUP, `130` SIGINT, `143` SIGTERM. (Usage and input errors are `2` and
 * are raised by `main` before this ever runs.)
 */
export async function runExec(options: ExecOptions): Promise<number> {
  let secrets = effectiveSecretValues(options.target.env)
  const say = (line: string): void => { console.error(redactSecrets(line, secrets)) }
  const writeOut = options.writeOut ?? ((text: string): void => { process.stdout.write(text) })
  const connectFn = options.connect ?? connect

  let connection: Connection
  try {
    connection = await connectFn({
      target: options.target,
      mode: options.mode,
      ...(options.bridgePath === undefined ? {} : { bridgePath: options.bridgePath }),
      ...(options.configOverrides === undefined ? {} : { configOverrides: options.configOverrides }),
      ...(options.additionalWritableRoots === undefined ? {} : { additionalWritableRoots: options.additionalWritableRoots }),
      ...(options.maxTokens === undefined ? {} : { maxTokens: options.maxTokens }),
    })
  } catch (error) {
    say(`exec failed: ${errorMessage(error)}`)
    return 1
  }
  secrets = effectiveSecretValues(connection.target.env)
  const client = connection.client
  const verbose = options.verbose === true
  const showThinking = options.showThinking === true || verbose

  /** One buffered thinking stream: complete lines are written as they arrive. */
  let reasoningPartial = ''
  const writeReasoning = (text: string): void => {
    reasoningPartial += text
    for (;;) {
      const nl = reasoningPartial.indexOf('\n')
      if (nl < 0) break
      const line = reasoningPartial.slice(0, nl)
      reasoningPartial = reasoningPartial.slice(nl + 1)
      say(`exec: thinking: ${line}`)
    }
  }
  const flushReasoning = (): void => {
    if (reasoningPartial.trim().length > 0) say(`exec: thinking: ${reasoningPartial.trimEnd()}`)
    reasoningPartial = ''
  }

  // ---- turn state -------------------------------------------------------------------------- //
  const turnState: ExecTurnState = {
    lastText: '',
    streamedText: '',
    sawAssistantMessage: false,
    lastReason: undefined,
    completed: undefined,
  }
  let sawRunning = false
  let idleAfterRunning = false
  let sawStreamReasoning = false
  let waitUnknownMethod = false
  let waitFailure: Error | undefined
  let childExited: string | undefined
  let interruptedSignal: NodeJS.Signals | undefined
  let timedOut = false
  let deniedApprovals = 0
  let deniedWorkerActions = 0
  const seenDeniedResults = new Set<string>()
  /**
   * The first tool result that reports `unsafe action denied` per tool/result identity: the
   * same denial is mentioned both in an approval rejection (counted above) and in the tool
   * result the worker returns, so the exit decision only needs to know at least one denial
   * happened — never to double-fail.
   */
  const noteWorkerDenial = (key: string, detail: string): void => {
    if (seenDeniedResults.has(key)) return
    seenDeniedResults.add(key)
    deniedWorkerActions += 1
    say(`exec: ${preview(detail, 160)}`)
  }

  const settledTurn = Promise.withResolvers<void>()
  let turnSettled = false
  const finishTurn = (): void => {
    if (turnSettled) return
    turnSettled = true
    settledTurn.resolve()
  }

  let cancelRequest: Promise<unknown> | undefined
  const cancelTurn = (): void => {
    if (cancelRequest !== undefined) return
    cancelRequest = client.request(BRIDGE_METHODS.sessionCancel, { sessionId: currentSessionId() }, { signal: AbortSignal.timeout(1500) })
      .catch(() => {
        try { connection.child?.kill?.('SIGTERM') } catch { /* already gone */ }
      })
  }
  let sessionId: string | undefined
  const currentSessionId = (): string => sessionId ?? ''

  // ---- session resolution ------------------------------------------------------------------ //
  let resumed = false
  if (options.continueLatest === true) {
    let listing: any
    try {
      listing = await client.request('session/list', { cwd: connection.target.cwd, limit: 1 })
    } catch (error) {
      say(`exec failed: cannot list sessions: ${errorMessage(error)}`)
      await closeQuietly(connection)
      return 1
    }
    const latest = Array.isArray(listing?.sessions) ? listing.sessions[0] as Record<string, any> | undefined : undefined
    const id = latest !== undefined && typeof latest.sessionId === 'string' && latest.sessionId.length > 0 ? latest.sessionId : undefined
    if (id === undefined) {
      say(`exec: no previous session for ${connection.target.cwd}`)
      await closeQuietly(connection)
      return 1
    }
    sessionId = id
    resumed = true
  } else if (options.resumeId !== undefined) {
    sessionId = options.resumeId
    resumed = true
  } else {
    sessionId = randomUUID()
  }

  const startSession = async (): Promise<number | undefined> => {
    if (resumed) {
      try {
        await client.request('session/resume', {
          sessionId,
          ...(options.permission === undefined ? {} : { permissionMode: options.permission }),
        })
        return undefined
      } catch (error) {
        if (options.permission !== undefined && isUnknownMethodError(error)) {
          say(`exec: --permission on a resumed session needs session/resume permissionMode support: ${errorMessage(error)}`)
        } else {
          say(`exec failed: cannot resume session ${String(sessionId)}: ${errorMessage(error)}`)
        }
        return 1
      }
    }
    if (options.permission === undefined) return undefined
    try {
      await client.request(BRIDGE_METHODS.sessionSetPermission, { sessionId, preset: options.permission })
      return undefined
    } catch (error) {
      if (isUnknownMethodError(error)) {
        say(`exec: --permission needs the dsh-tui bridge (this server does not implement session/set-permission): ${errorMessage(error)}`)
      } else {
        say(`exec failed: cannot apply --permission ${JSON.stringify(options.permission)}: ${errorMessage(error)}`)
      }
      return 1
    }
  }
  const startCode = await startSession()
  if (startCode !== undefined) {
    await closeQuietly(connection)
    return 1
  }

  if (options.printSessionId === true) say(`session_id: ${sessionId}`)

  // ---- notification handling --------------------------------------------------------------- //
  client.onNotification((method, params) => {
    const p = (params ?? {}) as Record<string, any>
    if (p.sessionId !== sessionId) return
    if (method === BRIDGE_STREAM_NOTIFICATION) {
      const chunk = (p.chunk ?? {}) as Record<string, any>
      if (chunk.type === 'reasoning-delta' && typeof chunk.text === 'string' && chunk.text.length > 0) {
        sawStreamReasoning = true
        if (showThinking) writeReasoning(chunk.text)
      } else if (chunk.type === 'text-delta' && typeof chunk.text === 'string' && chunk.text.length > 0) {
        turnState.streamedText += chunk.text
      }
      return
    }
    if (method === 'dsh-tui/worker-progress') {
      const texts = [p.summary, p.message, p.text]
        .filter((value): value is string => typeof value === 'string' && value.length > 0)
      if (texts.some(text => UNSAFE_ACTION_DENIED.test(text))) {
        noteWorkerDenial(`notice:${String(p.toolId ?? '')}:${String(p.tool ?? '')}:${texts.join(' ').slice(0, 80)}`, texts.find(text => UNSAFE_ACTION_DENIED.test(text)) ?? 'unsafe action denied')
      }
      if (verbose && p.phase === 'tool' && typeof p.tool === 'string') {
        say(`exec: worker ${String(p.kind ?? 'worker')} ${p.tool} ${preview(String(p.summary ?? ''), 100)}`)
      }
      return
    }
    if (method === 'session.event') {
      const event = (p.event ?? {}) as Record<string, any>
      const data = (event.data ?? {}) as Record<string, any>
      switch (event.type) {
        case 'assistant/message': {
          const blocks = Array.isArray(data.message?.content) ? data.message.content as Array<Record<string, any>> : []
          turnState.sawAssistantMessage = true
          turnState.lastText = blocks
            .filter(block => block?.type === 'text')
            .map(block => String(block.text ?? ''))
            .join('')
          if (showThinking) {
            const reasoning = blocks
              .filter(block => block?.type === 'reasoning')
              .map(block => String(block.thinking ?? block.text ?? ''))
              .join('')
            // Only when the bridge's stream deltas did not already carry this reasoning.
            if (reasoning.trim().length > 0 && !sawStreamReasoning) {
              writeReasoning(reasoning.endsWith('\n') ? reasoning : `${reasoning}\n`)
            }
          }
          if (verbose) {
            const calls = blocks.filter(block => block?.type === 'tool-call').map(block => String(block.name ?? '?'))
            if (calls.length > 0) say(`exec: tool calls: ${calls.join(', ')}`)
          }
          break
        }
        case 'tool/call':
          if (verbose) say(`exec: tool ${String(data.name ?? '?')} ${preview(String(data.arguments ?? ''), 120)}`)
          break
        case 'tool/result': {
          const text = toolResultText(data)
          const failed = data.error !== undefined || data.message?.isError === true
          if (verbose) say(`exec: result ${failed ? 'error' : 'ok'} ${String(data.name ?? 'tool')} ${preview(text, 120)}`)
          if (UNSAFE_ACTION_DENIED.test(text)) {
            const key = `result:${String(data.callId ?? data.callID ?? data.id ?? '')}:${preview(text, 60)}`
            noteWorkerDenial(key, text)
          }
          break
        }
        case 'turn/end':
          turnState.lastReason = reasonKind(data.reason)
          if (verbose) {
            say(`exec: turn ${data.turn === undefined ? '' : String(data.turn)} ended (${turnState.lastReason ?? 'unknown'})`.replace('  ', ' '))
          }
          break
        default:
          break
      }
      return
    }
    if (method === 'session.query.completed') {
      turnState.completed = {
        ...(typeof p.finishReason === 'string' ? { finishReason: p.finishReason } : {}),
        ...(typeof p.finalResponse === 'string' ? { finalResponse: p.finalResponse } : {}),
      }
      if (waitUnknownMethod) finishTurn()
      return
    }
    if (method === 'session.status') {
      if (p.status === 'running') sawRunning = true
      if (p.status === 'idle' && sawRunning) {
        idleAfterRunning = true
        if (waitUnknownMethod) finishTurn()
      }
    }
  })
  connection.onExit((exit) => {
    childExited = exit.signal !== null ? `signal ${exit.signal}` : `code ${exit.code ?? '?'}`
    finishTurn()
  })

  // ---- approvals / questions --------------------------------------------------------------- //
  client.onRequest(async (method, params) => {
    const p = (params ?? {}) as Record<string, any>
    if (method === 'approval/request') {
      if (options.yes === true) {
        if (verbose) say(`exec: approval auto-allowed: ${String(p.toolName ?? 'action')}`)
        return { outcome: 'allowed-once' }
      }
      deniedApprovals += 1
      const name = typeof p.toolName === 'string' && p.toolName.length > 0 ? p.toolName : 'action'
      const reason = typeof p.reason === 'string' ? preview(p.reason, 140) : ''
      say(`exec: approval denied: ${name}${reason.length === 0 ? '' : ` — ${reason}`}`)
      return { outcome: 'rejected' }
    }
    if (method === 'user-question/ask') {
      const questions = Array.isArray(p.questions) ? p.questions as Array<Record<string, any>> : []
      const question = typeof questions[0]?.question === 'string' ? questions[0].question : ''
      say(`exec: user question cancelled: ${preview(question, 140) || 'no question text'}`)
      return { cancelled: true }
    }
    throw new Error(`unhandled server request ${method}`)
  })

  // ---- signals & timeout ------------------------------------------------------------------- //
  const onSignal = (signal: NodeJS.Signals): void => {
    if (interruptedSignal !== undefined || timedOut) return
    interruptedSignal = signal
    cancelTurn()
    finishTurn()
  }
  const onSigint = (): void => { onSignal('SIGINT') }
  const onSigterm = (): void => { onSignal('SIGTERM') }
  const onSighup = (): void => { onSignal('SIGHUP') }
  process.on('SIGINT', onSigint)
  process.on('SIGTERM', onSigterm)
  process.on('SIGHUP', onSighup)
  let timeoutTimer: NodeJS.Timeout | undefined
  if (options.timeoutMs !== undefined && options.timeoutMs > 0) {
    timeoutTimer = setTimeout(() => {
      timedOut = true
      cancelTurn()
      finishTurn()
    }, options.timeoutMs)
  }

  try {
    try {
      await client.request('session/query', {
        sessionId,
        contentBlocks: [{ type: 'text', text: options.prompt }, ...(options.images ?? [])],
      })
    } catch (error) {
      // A cancel or close triggered by a signal / timeout rejects the in-flight query: the
      // signal's exit code (or 124) is the answer, not a generic runtime failure.
      if (interruptedSignal !== undefined) {
        const signal = interruptedSignal
        await finishCancel(cancelRequest, connection)
        return signalExitCode(signal)
      }
      if (timedOut) {
        await finishCancel(cancelRequest, connection)
        return 124
      }
      if (childExited !== undefined) {
        say(`exec failed: dsh child exited (${childExited}) before the turn completed`)
        return 1
      }
      say(`exec failed: ${errorMessage(error)}`)
      const detail = connection.diagnostics().slice(0, 8).join('\n')
      if (verbose && detail.length > 0) say(`diagnostics:\n${detail}`)
      return 1
    }
    // Prefer `session/wait`: it settles the root agent AND its managed subagents and rejects
    // an unrecovered agent failure. A server without it (older or third-party) falls back to
    // notification settlement (query completion or the running→idle status transition).
    void client.request('session/wait', { sessionId }).then(
      () => { finishTurn() },
      (error: unknown) => {
        if (isUnknownMethodError(error)) {
          waitUnknownMethod = true
          if (turnState.completed !== undefined || idleAfterRunning) finishTurn()
          return
        }
        waitFailure = error instanceof Error ? error : new Error(String(error))
        finishTurn()
      },
    )
    await settledTurn.promise
    flushReasoning()

    if (interruptedSignal !== undefined) {
      say(`exec: turn cancelled (${interruptedSignal})`)
      const signal = interruptedSignal
      await finishCancel(cancelRequest, connection)
      return signalExitCode(signal)
    }
    if (timedOut) {
      say('exec: timed out — the turn was cancelled')
      await finishCancel(cancelRequest, connection)
      return 124
    }
    if (childExited !== undefined) {
      say(`exec failed: dsh child exited (${childExited}) before the turn completed`)
      return 1
    }
    if (waitFailure !== undefined) {
      say(`exec failed: ${waitFailure.message}`)
      return 1
    }

    const finalText = turnState.completed?.finalResponse !== undefined
      ? turnState.completed.finalResponse
      : (turnState.sawAssistantMessage ? turnState.lastText : turnState.streamedText)
    const finishReason = turnState.completed?.finishReason ?? turnState.lastReason
    if (finalText.length > 0) writeOut(finalText.endsWith('\n') ? finalText : `${finalText}\n`)

    const denied = deniedApprovals + deniedWorkerActions
    if (denied > 0 && options.allowDenied !== true) {
      if (verbose) say(`exec: ${denied} action(s) were denied during the turn`)
      say('unsafe action denied (pass --yes or --allow-unsafe to allow automatically)')
      return 1
    }
    const allowTruncated = options.allowTruncated === true
    if (rawFinishIsComplete(finishReason)) return 0
    if (allowTruncated && rawFinishIsTruncated(finishReason)) return 0
    if (rawFinishIsTruncated(finishReason)) {
      say(`exec: the answer was truncated (finish=${String(finishReason)}) — pass --allow-truncated to treat it as success`)
    } else if (finishReason === undefined || finishReason.length === 0) {
      say('exec: the turn ended without a finish reason — the answer may be incomplete')
    } else {
      say(`exec: the turn ended incomplete (finish=${finishReason})`)
    }
    return 1
  } finally {
    process.off('SIGINT', onSigint)
    process.off('SIGTERM', onSigterm)
    process.off('SIGHUP', onSighup)
    if (timeoutTimer !== undefined) clearTimeout(timeoutTimer)
    if (cancelRequest === undefined) await closeQuietly(connection)
  }
}

/** Wait (bounded) for an in-flight `session/cancel` before closing the connection. */
async function finishCancel(cancelRequest: Promise<unknown> | undefined, connection: Connection): Promise<void> {
  if (cancelRequest !== undefined) await Promise.race([cancelRequest, delay(2000)])
  await closeQuietly(connection)
}

async function closeQuietly(connection: Connection): Promise<void> {
  try { await connection.close() } catch { /* already gone */ }
}
