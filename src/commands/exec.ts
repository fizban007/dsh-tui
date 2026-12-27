import { randomUUID } from 'node:crypto'
import { readFileSync, realpathSync, statSync } from 'node:fs'
import { basename, resolve as resolvePath } from 'node:path'
import { BRIDGE_METHODS, BRIDGE_STREAM_NOTIFICATION } from '../core/bridge-contract.js'
import { lookupResumeSessionId, RESUME_SCAN_LIMIT } from '../core/sessions.js'
import { createStreamingSecretRedactor, effectiveSecretValues, redactSecrets, type StreamingSecretRedactor } from '../core/redact.js'
import type { WorktreeInfo } from '../core/worktree.js'
import { connect, connectAbortedError } from '../dsh/connection.js'
import type { Connection, ConnectionMode } from '../dsh/connection.js'
import { createExecEventsForProfile } from '../profiles/exec-resolve.js'
import type { ExecEventTranslator, ExecProfileEvent } from '../profiles/types.js'
import type { ConfigOverrides, ResolvedProfile } from '../types.js'
import { stripTerminalControls } from '../ui/text.js'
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
 * - session continuity: `--resume <id-or-title>` resumes that session, `-c`/`--continue` picks the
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
 * - native structured outputs: `--output-json`, `--output-schema <path|->` and `--output-lark
 *   <path>` (mutually exclusive, validated before `dsh` spawns) are applied before prompt 1
 *   through the capability-gated `flare/set-answer-format` bridge verb; a bridge that does not
 *   advertise it (the dst profile, `--stock`, a vanilla server) fails closed with exit 2
 *   instead of running unconstrained;
 * - `SIGINT`/`SIGTERM`/`SIGHUP` cancel the turn with a bounded grace period and exit 130 /
 *   143 / 129; a second `SIGINT` during that teardown force-exits 130; `--timeout <duration>`
 *   cancels and exits 124; `--allow-truncated` matches `dst raw` (exit 0 only for a complete
 *   finish reason unless opted in).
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

/**
 * `JSON.stringify`, additionally escaping the DEL (`U+007F`) and 8-bit C1 control characters
 * (`U+0080..U+009F`) as `\u00xx`. `JSON.stringify` already escapes C0 controls but leaves
 * these raw, so a model-emitted or tool-emitted control byte could otherwise travel through a
 * structured record as an invisible terminal control character; the escaped form parses back
 * to the exact same string.
 */
export function safeJsonStringify(value: unknown): string {
  const json = JSON.stringify(value)
  if (json === undefined) return 'null'
  return json.replace(/[\u007f-\u009f]/g, ch => `\\u${ch.charCodeAt(0).toString(16).padStart(4, '0')}`)
}

/**
 * Strip terminal control sequences from model-emitted text before it is written to an
 * interactive TTY. 8-bit C1 introducers (CSI `U+009B`, OSC `U+009D`, ST `U+009C`, …) are
 * rewritten to their 7-bit ESC forms first so the complete sequence is consumed by the
 * shared sanitizer rather than leaving its parameters behind; remaining C0/C1 controls and
 * DEL are dropped, `\n`/`\t` are kept, and a lone `\r` becomes a line break.
 */
function sanitizeTtyText(text: string): string {
  const normalized = text
    .replace(/\u009b/g, '\x1b[')
    .replace(/\u009d/g, '\x1b]')
    .replace(/\u0090/g, '\x1bP')
    .replace(/\u0098/g, '\x1bX')
    .replace(/\u009e/g, '\x1b^')
    .replace(/\u009f/g, '\x1b_')
    .replace(/\u009c/g, '\x1b\\')
  return stripTerminalControls(normalized)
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
 * Largest `--timeout` Node's timer can hold: signed 32-bit milliseconds (~24.85 days). A
 * bigger delay overflows the timer field and fires after 1 ms, so `--timeout 600h` used to
 * exit 124 at once (v0.6.4 L04); values above the ceiling are a usage error instead.
 */
export const MAX_EXEC_TIMEOUT_MS = 2_147_483_647

/**
 * Parse a `--timeout` duration into milliseconds: `5000ms`, `30s`, `2m`, `1h`, or a plain
 * number of seconds (GNU `timeout`'s convention). Zero, negative, unparseable and
 * timer-overflowing values are usage errors raised before `dsh` spawns.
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
  if (ms > MAX_EXEC_TIMEOUT_MS) {
    throw new ExecUsageError(
      `--timeout ${JSON.stringify(String(raw ?? ''))} is ${ms} ms, above the ${MAX_EXEC_TIMEOUT_MS} ms (about 24.8 days) Node timer limit`,
    )
  }
  return ms
}

/** Validate a `--permission <preset>` value: a non-empty name. */
export function parseExecPermission(raw: string): string {
  const preset = String(raw ?? '').trim()
  if (preset.length === 0) throw new ExecUsageError('--permission needs a preset name (e.g. read-only, workspace-write, danger-full-access)')
  return preset
}

/**
 * Parse `--max-turns <n>`: a positive safe integer. Zero, negative, fractional, empty and
 * non-numeric values are usage errors raised before `dsh` spawns.
 */
export function parseExecMaxTurns(raw: string): number {
  const trimmed = String(raw ?? '').trim()
  const value = /^[0-9]+$/.test(trimmed) ? Number(trimmed) : Number.NaN
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new ExecUsageError(`--max-turns needs a positive integer (got ${JSON.stringify(String(raw ?? ''))})`)
  }
  return value
}

/** One tool name as accepted by `--tools`/`--disallowed-tools`. */
const EXEC_TOOL_NAME_PATTERN = /^[A-Za-z0-9_.:-]+$/

/**
 * Parse a repeatable comma-separated tool list (`--tools scout,audit --tools modify`).
 * Every entry is trimmed, duplicated names are removed and empty entries are rejected with
 * a usage error rather than silently ignored. `undefined` (flag absent) stays `undefined`.
 */
export function parseExecToolList(
  raw: string | readonly string[] | undefined,
  flag = '--tools',
): string[] | undefined {
  if (raw === undefined) return undefined
  const entries = typeof raw === 'string' ? [raw] : [...raw]
  if (entries.length === 0) throw new ExecUsageError(`${flag} needs at least one tool name`)
  const names: string[] = []
  for (const entry of entries) {
    if (typeof entry !== 'string') throw new ExecUsageError(`${flag} needs a comma-separated list of tool names`)
    const parts = entry.split(',')
    for (const part of parts) {
      const name = part.trim()
      if (name.length === 0) {
        throw new ExecUsageError(`${flag} contains an empty tool name (use a comma-separated list like scout,audit)`)
      }
      if (!EXEC_TOOL_NAME_PATTERN.test(name)) {
        throw new ExecUsageError(`${flag} has an invalid tool name ${JSON.stringify(name)}`)
      }
      if (!names.includes(name)) names.push(name)
    }
  }
  if (names.length === 0) throw new ExecUsageError(`${flag} needs at least one tool name`)
  return names
}

/**
 * Refuse a contradictory `--tools`/`--disallowed-tools` pair: a non-empty allow list whose
 * every member is also denied leaves no tool to call. An explicit empty allow list is a
 * separate (direct-RPC) case; a deny-only list that removes every tool is allowed.
 */
export function assertExecToolFilter(tools: readonly string[] | undefined, disallowed: readonly string[] | undefined): void {
  if (tools === undefined || disallowed === undefined || tools.length === 0) return
  const allowed = tools.filter(name => !disallowed.includes(name))
  if (allowed.length === 0) {
    throw new ExecUsageError('--tools and --disallowed-tools leave no tools (contradictory tool filter)')
  }
}

// ---- native structured output (`--output-json` / `--output-schema` / `--output-lark`) ----------- //

/**
 * Cap on one `--output-schema` / `--output-lark` input (256 KiB). A schema or grammar is a
 * small declaration; an oversized input is a usage error raised before `dsh` spawns, never
 * something sent to the server to fail the turn.
 */
export const MAX_EXEC_ANSWER_FORMAT_BYTES = 256 * 1024

/**
 * The bridge verb that carries a native answer format to the Flare provider
 * (`flare/set-answer-format`, capability-gated on `flare` + `flareAnswerFormat`). A profile
 * whose bridge does not advertise it cannot honour `--output-json`/`--output-schema`/
 * `--output-lark`, so `runExec` fails closed with exit 2 instead of running unconstrained.
 */
export const FLARE_ANSWER_FORMAT_METHOD = 'flare/set-answer-format'

/** One native structured-answer format, in the shape `flare/set-answer-format` accepts. */
export type ExecAnswerFormat =
  | { kind: 'json_object' }
  | { kind: 'json_schema'; schema: string }
  | { kind: 'lark'; grammar: string }

/** The CLI flags that select one native answer format (at most one may be given). */
export interface ExecAnswerFormatFlags {
  /** `--output-schema <path|->`: a JSON Schema object file, or `-` to read stdin. */
  outputSchema?: string
  /** `--output-lark <path>`: a Lark grammar file. */
  outputLark?: string
  /** `--output-json`: the server's JSON-object mode (no schema). */
  outputJson?: boolean
}

/** The prompt-source facts that decide whether stdin is already spoken for. */
export interface ExecPromptSource {
  words: readonly string[]
  promptFile?: string
  stdinTty: boolean
}

/**
 * Whether the prompt will be read from stdin: an explicit standalone `-`, or piped stdin with
 * no positional words and no `--prompt-file`. `--output-schema -` would compete for the same
 * stream, so `main` refuses that combination before reading either.
 */
export function promptReadsStdin(source: ExecPromptSource): boolean {
  if (source.promptFile !== undefined) return false
  if (source.words[0] === '-') return true
  return source.words.length === 0 && !source.stdinTty
}

/** Refuse more than one of `--output-json`, `--output-schema`, `--output-lark`. */
export function assertExecAnswerFormatExclusive(flags: ExecAnswerFormatFlags): void {
  const chosen: string[] = []
  if (flags.outputJson === true) chosen.push('--output-json')
  if (flags.outputSchema !== undefined) chosen.push('--output-schema')
  if (flags.outputLark !== undefined) chosen.push('--output-lark')
  if (chosen.length > 1) {
    throw new ExecUsageError(`choose only one of --output-json, --output-schema <path|-> or --output-lark <path> (got ${chosen.join(' and ')})`)
  }
}

/**
 * Refuse `--output-schema -` when the prompt itself reads stdin.
 *
 * Both would drain the same stream, and whichever read first would starve the other — a
 * usage error before either is consumed is the only unambiguous answer.
 */
export function assertExecOutputSchemaStdinFree(flags: ExecAnswerFormatFlags, source: ExecPromptSource): void {
  if (flags.outputSchema !== '-' || !promptReadsStdin(source)) return
  throw new ExecUsageError('--output-schema - reads stdin: give the prompt as words or with --prompt-file <path>')
}

/** Read a schema/grammar file with the shared size and emptiness checks. */
function readAnswerFormatFile(flag: string, filePath: string, readFile: (filePath: string) => string): string {
  const shown = JSON.stringify(filePath)
  let text: string
  try {
    text = readFile(filePath)
  } catch (error) {
    throw new ExecUsageError(`${flag} ${shown}: ${errorMessage(error)}`)
  }
  const bytes = Buffer.byteLength(text, 'utf8')
  if (bytes > MAX_EXEC_ANSWER_FORMAT_BYTES) {
    throw new ExecUsageError(`${flag} ${shown} is ${bytes} bytes (limit ${MAX_EXEC_ANSWER_FORMAT_BYTES})`)
  }
  if (text.trim().length === 0) throw new ExecUsageError(`${flag} ${shown} is empty`)
  return text
}

export interface ExecAnswerFormatInput {
  flags: ExecAnswerFormatFlags
  /** Reads a schema/grammar file; injectable for tests. */
  readFile?: (filePath: string) => string
  /** Reads stdin, used only by `--output-schema -`; injectable for tests. */
  readStdin?: () => Promise<string>
}

/**
 * Resolve the native answer format from the three mutually exclusive flags.
 *
 * Everything that can fail is a usage error (exit 2) raised before `dsh` spawns:
 * more than one flag, an unreadable or oversized file, an empty schema/grammar, invalid
 * JSON, or a `--output-schema` whose text is not a JSON object (a schema that is not an
 * object could never constrain the server's grammar). Returns `undefined` when none of the
 * flags was given.
 */
export async function loadExecAnswerFormat(input: ExecAnswerFormatInput): Promise<ExecAnswerFormat | undefined> {
  const { flags } = input
  assertExecAnswerFormatExclusive(flags)
  if (flags.outputJson === true) return { kind: 'json_object' }
  const readFile = input.readFile ?? ((filePath: string): string => readFileSync(filePath, 'utf8'))
  if (flags.outputSchema !== undefined) {
    let text: string
    if (flags.outputSchema === '-') {
      try {
        text = await (input.readStdin ?? (() => readStdinText()))()
      } catch (error) {
        throw new ExecUsageError(`--output-schema -: cannot read stdin: ${errorMessage(error)}`)
      }
      const bytes = Buffer.byteLength(text, 'utf8')
      if (bytes > MAX_EXEC_ANSWER_FORMAT_BYTES) {
        throw new ExecUsageError(`--output-schema - is ${bytes} bytes (limit ${MAX_EXEC_ANSWER_FORMAT_BYTES})`)
      }
      if (text.trim().length === 0) throw new ExecUsageError('--output-schema - is empty')
    } else {
      text = readAnswerFormatFile('--output-schema', flags.outputSchema, readFile)
    }
    const schema = text.trim()
    let parsed: unknown
    try {
      parsed = JSON.parse(schema)
    } catch (error) {
      throw new ExecUsageError(`--output-schema must be valid JSON: ${errorMessage(error)}`)
    }
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new ExecUsageError('--output-schema must be a JSON object (a JSON Schema)')
    }
    return { kind: 'json_schema', schema }
  }
  if (flags.outputLark !== undefined) {
    return { kind: 'lark', grammar: readAnswerFormatFile('--output-lark', flags.outputLark, readFile) }
  }
  return undefined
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

/**
 * Canonical form of a workspace directory for comparison: the resolved realpath when the
 * directory is accessible, `path.resolve` otherwise (so a not-yet-created directory still
 * compares by its lexical path instead of failing the comparison).
 */
function canonicalDirectory(dir: string): string {
  try {
    return realpathSync(dir)
  } catch {
    return resolvePath(dir)
  }
}

/** Whether two directories name the same place once symlinks are resolved. */
function sameDirectory(left: string, right: string): boolean {
  return canonicalDirectory(left) === canonicalDirectory(right)
}

function signalExitCode(signal: NodeJS.Signals): number {
  if (signal === 'SIGINT') return 130
  if (signal === 'SIGHUP') return 129
  return 143
}

function delay(ms: number): Promise<void> {
  return new Promise(resolve => { setTimeout(resolve, ms) })
}

// ---- output formats & structured records --------------------------------------------------------- //

/** What `dst exec` writes to stdout: the final answer, one JSON summary, or an NDJSON stream. */
export type ExecOutputFormat = 'text' | 'json' | 'ndjson'

const EXEC_OUTPUT_FORMATS: readonly ExecOutputFormat[] = ['text', 'json', 'ndjson']

/** Version stamped on every `dst` v1 structured record (NDJSON events, `result`, `error`). */
export const EXEC_EVENT_VERSION = 1
/** Cap on one non-`final` string field of a structured record (8 KiB, matching `dsh-headless`). */
export const MAX_EXEC_FIELD_BYTES = 8 * 1024
/** Cap on one whole non-`final` NDJSON line (32 KiB, matching `dsh-headless`). */
export const MAX_EXEC_LINE_BYTES = 32 * 1024
/** Cap on the nesting depth of a structured record; deeper values are marked truncated. */
export const MAX_EXEC_DEPTH = 64

/**
 * Resolve `--output-format <text|json|ndjson>` together with the `--json` alias.
 *
 * `--json` selects `ndjson` (the streaming form scripts pipe through `jq`); giving it beside
 * `--output-format text` or `--output-format json` is a conflict (exit 2) rather than one
 * flag silently winning. Unknown formats are usage errors too.
 */
export function parseExecOutputFormat(raw: string | undefined, jsonAlias: boolean): ExecOutputFormat {
  if (raw === undefined) return jsonAlias ? 'ndjson' : 'text'
  const format = raw.trim().toLowerCase()
  if (!EXEC_OUTPUT_FORMATS.includes(format as ExecOutputFormat)) {
    throw new ExecUsageError(`--output-format needs text, json or ndjson (got ${JSON.stringify(String(raw))})`)
  }
  if (jsonAlias && format !== 'ndjson') {
    throw new ExecUsageError(`--json selects ndjson output: choose either --json or --output-format ${format}`)
  }
  return format as ExecOutputFormat
}

/** Validate `--include-deltas`: only the NDJSON stream carries token deltas. */
export function parseExecIncludeDeltas(format: ExecOutputFormat, includeDeltas: boolean): boolean {
  if (!includeDeltas) return false
  if (format !== 'ndjson') {
    throw new ExecUsageError('--include-deltas needs --output-format ndjson (or --json)')
  }
  return true
}

/** The structured `error` record (`{ type: 'error', version: 1, message, code, exitCode }`). */
export interface ExecJsonError {
  type: 'error'
  version: number
  message: string
  code: string
  exitCode: number
}

/**
 * Build the structured error object a `json`/`ndjson` run writes to stdout on failure.
 *
 * The message is redacted (secrets from `env`) and capped like any non-final field, so a
 * failure never leaks a credential into a JSON stream or grows past the field cap.
 */
export function execErrorRecord(
  message: string,
  exitCode: number,
  code: string = 'error',
  env: NodeJS.ProcessEnv = process.env,
): ExecJsonError {
  const secrets = effectiveSecretValues({}, env)
  return {
    type: 'error',
    version: EXEC_EVENT_VERSION,
    message: truncateExecString(redactSecrets(String(message ?? ''), secrets), MAX_EXEC_FIELD_BYTES).text,
    code,
    exitCode,
  }
}

/**
 * Write one structured `error` object to stdout: used by `main` for a usage error raised
 * before `runExec` (bad flag, missing prompt/image, unreadable file) when `--json` or
 * `--output-format json|ndjson` asked for structured output.
 */
export function writeExecJsonError(
  message: string,
  exitCode: number,
  code: string = 'error',
  env: NodeJS.ProcessEnv = process.env,
): void {
  const line = `${safeJsonStringify(execErrorRecord(message, exitCode, code, env))}\n`
  try {
    process.stdout.write(line)
  } catch (error) {
    console.error(`exec: failed to write stdout: ${preview(errorMessage(error), 200)}`)
  }
}

/**
 * Cut `text` to at most `maxBytes` UTF-8 bytes on a code-point boundary, ending with `…`
 * when it had to give way. Never splits a multi-byte character, so the capped string stays
 * valid JSON/UTF-8.
 */
export function truncateExecString(text: string, maxBytes: number = MAX_EXEC_FIELD_BYTES): { text: string; truncated: boolean } {
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return { text, truncated: false }
  if (maxBytes < 4) return { text: '', truncated: true }
  const budget = maxBytes - Buffer.byteLength('…', 'utf8')
  let bytes = 0
  let cut = ''
  for (const ch of text) {
    const size = Buffer.byteLength(ch, 'utf8')
    if (bytes + size > budget) break
    cut += ch
    bytes += size
  }
  return { text: `${cut}…`, truncated: true }
}

interface SanitizedValue {
  value: unknown
  truncated: boolean
}

/** Redact every string inside `value`, cap it at 8 KiB, and cut recursion at depth 64. */
function sanitizeExecValue(value: unknown, secrets: readonly string[], depth: number): SanitizedValue {
  if (typeof value === 'string') {
    const bounded = truncateExecString(redactSecrets(value, secrets), MAX_EXEC_FIELD_BYTES)
    return { value: bounded.text, truncated: bounded.truncated }
  }
  if (value === null || typeof value === 'number' || typeof value === 'boolean') return { value, truncated: false }
  if (typeof value === 'bigint') return { value: value.toString(), truncated: false }
  if (value === undefined || typeof value === 'function' || typeof value === 'symbol') {
    return { value: undefined, truncated: false }
  }
  if (depth >= MAX_EXEC_DEPTH) return { value: '[truncated: depth]', truncated: true }
  if (Array.isArray(value)) {
    let truncated = false
    const out: unknown[] = []
    for (const item of value) {
      const clean = sanitizeExecValue(item, secrets, depth + 1)
      if (clean.truncated) truncated = true
      if (clean.value !== undefined) out.push(clean.value)
    }
    return { value: out, truncated }
  }
  let truncated = false
  const out: Record<string, unknown> = {}
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    const clean = sanitizeExecValue(item, secrets, depth + 1)
    // Keys are attacker-adjacent text too (a tool's structured output can key a map by a
    // secret): redact and cap them like values.
    const boundedKey = truncateExecString(redactSecrets(key, secrets), MAX_EXEC_FIELD_BYTES)
    if (clean.truncated || boundedKey.truncated) truncated = true
    if (clean.value !== undefined) out[boundedKey.text] = clean.value
  }
  return { value: out, truncated }
}

/** Hard shrink used only when a record still exceeds the 32 KiB line cap after field caps. */
function shrinkForLine(value: unknown, depth: number): unknown {
  if (typeof value === 'string') return truncateExecString(value, 512).text
  if (value === null || typeof value !== 'object') return value
  if (depth >= 8) return '[truncated: depth]'
  if (Array.isArray(value)) return value.slice(0, 8).map(item => shrinkForLine(item, depth + 1))
  const out: Record<string, unknown> = {}
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) out[key] = shrinkForLine(item, depth + 1)
  return out
}

/**
 * Encode one non-`final` NDJSON record: `type` then `version: 1`, every string redacted and
 * capped at 8 KiB, depth capped at 64, and the whole line capped at 32 KiB. A record that
 * had to be bounded anywhere carries `truncated: true`.
 */
export function encodeExecEventLine(record: { type?: unknown; [key: string]: unknown }, secrets: readonly string[]): string {
  const { type, ...rest } = record
  const eventType = typeof type === 'string' && type.length > 0 ? type : 'event'
  const sanitized = sanitizeExecValue(rest, secrets, 1)
  const fields = (sanitized.value ?? {}) as Record<string, unknown>
  const ordered: Record<string, unknown> = { type: eventType, version: EXEC_EVENT_VERSION, ...fields }
  if (sanitized.truncated) ordered.truncated = true
  // The cap covers the trailing `\n` the caller writes after the line: a wire line is
  // `line + '\n'`, and a 32 KiB cap that ignored the newline let a record land at 32769
  // bytes on the wire.
  const fitsLine = (candidate: string): boolean => Buffer.byteLength(candidate, 'utf8') + 1 <= MAX_EXEC_LINE_BYTES
  let line = safeJsonStringify(ordered)
  if (fitsLine(line)) return line
  // Over the whole-line cap even with every field bounded: shrink hard, mark truncated.
  const reduced: Record<string, unknown> = { type: eventType, version: EXEC_EVENT_VERSION }
  for (const [key, item] of Object.entries(fields)) reduced[key] = shrinkForLine(item, 0)
  reduced.truncated = true
  line = safeJsonStringify(reduced)
  if (fitsLine(line)) return line
  return safeJsonStringify({ type: eventType, version: EXEC_EVENT_VERSION, truncated: true })
}

/**
 * Encode the terminal `final` record: its `text` is the complete lossless answer (never
 * redacted, never capped); every other field is redacted and capped like any event.
 */
export function encodeExecFinalLine(record: { type: 'final'; [key: string]: unknown }, secrets: readonly string[]): string {
  const { type: _type, text, ...rest } = record
  const sanitized = sanitizeExecValue(rest, secrets, 1)
  const fields = (sanitized.value ?? {}) as Record<string, unknown>
  const ordered: Record<string, unknown> = { type: 'final', version: EXEC_EVENT_VERSION, ...fields }
  if (sanitized.truncated) ordered.truncated = true
  if (typeof text === 'string') ordered.text = text
  return safeJsonStringify(ordered)
}

function numberField(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

/** Normalize a per-step `usage` object to the known token counters (absent when none). */
function stepUsage(raw: unknown): Record<string, number> | undefined {
  if (raw === null || typeof raw !== 'object') return undefined
  const usage = raw as Record<string, unknown>
  const out: Record<string, number> = {}
  for (const key of ['inputTokens', 'outputTokens', 'cacheReadTokens', 'totalTokens'] as const) {
    const value = usage[key]
    if (typeof value === 'number' && Number.isFinite(value)) out[key] = value
  }
  return Object.keys(out).length === 0 ? undefined : out
}

function accumulateUsage(totals: Record<string, number>, step: Record<string, number>): void {
  for (const [key, value] of Object.entries(step)) totals[key] = (totals[key] ?? 0) + value
}

// ---- runExec ------------------------------------------------------------------------------------ //

/** What a denial in the transcript looks like, from the Flare worker or any other tool. */
const UNSAFE_ACTION_DENIED = /unsafe action denied/i

/**
 * A producer appends its structured approval action to the reason as a JSON line behind a
 * leading `⚑` marker (`\n⚑flare-action:v1 {...}`): wire payload for the interactive modal,
 * never prose. The human line for a stderr notice is the reason without that line, clipped
 * at its first newline.
 */
const APPROVAL_PAYLOAD_LINE = /\n⚑[\s\S]*$/

function approvalReasonForDisplay(rawReason: string): string {
  const withoutPayload = rawReason.replace(APPROVAL_PAYLOAD_LINE, '')
  const nl = withoutPayload.indexOf('\n')
  return (nl < 0 ? withoutPayload : withoutPayload.slice(0, nl)).trim()
}

export interface ExecOptions {
  profile: ResolvedProfile
  mode: ConnectionMode
  bridgePath?: string
  configOverrides?: ConfigOverrides
  additionalWritableRoots?: readonly string[]
  maxTokens?: number
  /** The resolved, non-blank prompt text (`resolveExecPrompt`). */
  prompt: string
  /** Validated inline image blocks (`loadExecImages`). */
  images?: readonly ExecImageBlock[]
  /** Resume this session id, unique id prefix or title through `session/resume`. */
  resumeId?: string
  /** `-c` / `--continue`: resume the most recent session for the profile cwd. */
  continueLatest?: boolean
  /**
   * True when `--cwd` / `--repo` was passed explicitly on the command line (not the default
   * `process.cwd()`). A resumed session keeps the directory it was created in, so an explicit
   * directory that disagrees with the session's live working directory is moved through
   * `session/working-directory/set` and re-verified, or the run fails closed — never writing
   * to one checkout while reporting another.
   */
  explicitCwd?: boolean
  /** `--permission <preset>`: applied before prompt 1 on fresh and resumed sessions alike. */
  permission?: string
  /** `--yes`: auto-approve SDK `approval/request`s with `allowed-once`. */
  yes?: boolean
  /** `--allow-denied`: a denied approval no longer fails a completed turn. */
  allowDenied?: boolean
  /** `--allow-truncated`: treat a token-limited or max-turns-capped answer as success. */
  allowTruncated?: boolean
  /** `--max-turns <n>`: hard cap on assistant/model rounds; exceeding it cancels the turn. */
  maxTurns?: number
  /** `--tools <list>`: allowlist forwarded to the capability-gated `session/tool-filter` bridge verb. */
  tools?: readonly string[]
  /** `--disallowed-tools <list>`: denylist forwarded to `session/tool-filter`. */
  disallowedTools?: readonly string[]
  /** Resolved `-w/--worktree` selection, reported on stderr; the profile cwd is already the worktree. */
  worktree?: WorktreeInfo
  /** `--verbose`: stream tool/reasoning progress lines to stderr. */
  verbose?: boolean
  /** `--show-thinking`: stream reasoning deltas to stderr. */
  showThinking?: boolean
  /** `--print-session-id`: write `session_id: <id>` to stderr (text mode). */
  printSessionId?: boolean
  /** `--timeout` in milliseconds; the turn is cancelled with exit 124 when it elapses. */
  timeoutMs?: number
  /** `--output-format`: `text` (default), `json` (one summary object) or `ndjson` (events). */
  outputFormat?: ExecOutputFormat
  /** `--include-deltas`: NDJSON also streams `reasoning_delta` / `text_delta` events. */
  includeDeltas?: boolean
  /**
   * `--output-json` / `--output-schema` / `--output-lark`: a native answer format applied
   * through the capability-gated `flare/set-answer-format` bridge verb before prompt 1. A
   * bridge that does not advertise the verb fails closed (exit 2).
   */
  answerFormat?: ExecAnswerFormat
  /** Test seam: replaces `connect()` with a scripted fake connection. */
  connect?: typeof connect
  /** Test seam: replaces the stdout writer (may be sync or async; a throw/rejection fails the run). */
  writeOut?: (text: string) => void | Promise<void>
  /** Test seam: overrides `process.stdout.isTTY` for text-mode terminal sanitization. */
  stdoutIsTTY?: boolean
  /** Test seam: replaces `process.exit()` for the second-SIGINT forced exit. */
  exit?: (code: number) => void
}

/** What one finished `exec` turn reported, for the exit-code decision. */
interface ExecTurnState {
  lastText: string
  streamedText: string
  sawAssistantMessage: boolean
  lastReason: string | undefined
  completed: { finishReason?: string; finalResponse?: string } | undefined
}

/** The outcome of one run, before the stdout epilogue turns it into text / JSON / NDJSON. */
export type ExecStatus = 'ok' | 'denied' | 'truncated' | 'max_turns' | 'timeout' | 'aborted' | 'error'

interface ExecOutcome {
  exitCode: number
  status: ExecStatus
  /** Whether a turn ran: `json` emits a `result` (not `error`) and `ndjson` a `final`. */
  hadTurn: boolean
  sessionId: string | undefined
  profile: string
  provider: string | null
  model: string | null
  effort: string | null
  cwd: string
  resumed: boolean
  finishReason: string | undefined
  /** The final assistant answer, verbatim (lossless; never redacted or capped). */
  text: string
  usage: Record<string, number>
  toolCalls: number
  deniedApprovals: number
  durationMs: number
  /** Why a non-zero exit happened (redacted by the record encoders). */
  error: string | undefined
  /** Short machine-readable error kind for the `error` record's `code`. */
  errorCode: string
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

/** Per-run state shared by the inner runner and the stdout epilogue. */
interface RunExecScope {
  format: ExecOutputFormat
  includeDeltas: boolean
  writeOut: (text: string) => void
  say: (line: string) => void
  emitEvent: (record: ExecProfileEvent | { type: string; [key: string]: unknown }) => void
  secrets: () => readonly string[]
  setSecrets: (values: readonly string[]) => void
  startedAt: number
}

/** A queued stdout sink: every write is settled in order and its failure is latched. */
interface ExecWriteSink {
  write(text: string): void
  flush(): Promise<void>
  readonly error: Error | undefined
}

function asError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error))
}

/**
 * Wrap an injected `writeOut` seam in a serial queue: synchronous throws and rejected
 * promises are latched as one stdout failure instead of escaping, and `flush()` waits for
 * every queued write so the run never reports success before its output has settled.
 */
function createWriteOutSink(writeOut: (text: string) => void | Promise<void>): ExecWriteSink {
  let chain: Promise<void> = Promise.resolve()
  let failure: Error | undefined
  return {
    write(text: string): void {
      if (failure !== undefined) return
      chain = chain.then(async () => {
        if (failure !== undefined) return
        try {
          await writeOut(text)
        } catch (error) {
          if (failure === undefined) failure = asError(error)
        }
      })
    },
    async flush(): Promise<void> {
      await chain
    },
    get error(): Error | undefined { return failure },
  }
}

/**
 * The real stdout sink: write each chunk and wait for its completion callback (or a stream
 * `error`/`close` event) before the next one, so an `EPIPE`/`ENOSPC`/stream failure is
 * detected and flushed rather than ignored. There is no timer shortcut: a buffered write
 * that returned `true` still settles only when Node invokes the write callback or the
 * stream errors/closes, so an asynchronous EPIPE/ENOSPC delivered after the write call is
 * never missed.
 */
function createStdoutSink(stream: NodeJS.WriteStream = process.stdout): ExecWriteSink {
  let chain: Promise<void> = Promise.resolve()
  let failure: Error | undefined
  let abortPending: ((error: Error) => void) | undefined
  const onError = (error: Error): void => {
    if (failure === undefined) failure = asError(error)
    abortPending?.(asError(error))
  }
  const onClose = (): void => {
    if (abortPending === undefined) return
    const error = Object.assign(new Error('stdout stream closed before the write completed'), { code: 'ERR_STREAM_PREMATURE_CLOSE' })
    if (failure === undefined) failure = error
    abortPending(error)
  }
  stream.on('error', onError)
  stream.on('close', onClose)
  const writeChunk = (text: string): Promise<void> => new Promise<void>((resolve) => {
    if (failure !== undefined) {
      resolve()
      return
    }
    let settled = false
    const settle = (error?: Error | null): void => {
      if (error !== undefined && error !== null && failure === undefined) failure = asError(error)
      if (settled) return
      settled = true
      abortPending = undefined
      resolve()
    }
    abortPending = (error: Error): void => { settle(error) }
    try {
      stream.write(text, (error?: Error | null) => { settle(error) })
    } catch (error) {
      settle(asError(error))
    }
  })
  return {
    write(text: string): void {
      chain = chain.then(async () => {
        if (failure !== undefined) return
        await writeChunk(text)
      })
    },
    async flush(): Promise<void> {
      await chain
      stream.off('error', onError)
      stream.off('close', onClose)
    },
    get error(): Error | undefined { return failure },
  }
}

/**
 * Run one headless turn and return the process exit code.
 *
 * Exit codes: `0` complete success (or `--allow-truncated` on a truncated/max-turns turn),
 * `1` runtime / turn / denial / incomplete / truncated / max-turns error, `2` usage or an
 * unenforceable filter/answer-format request, `124` timeout, `129` SIGHUP, `130` SIGINT,
 * `143` SIGTERM. (Usage and input errors are `2` and are raised by `main` before this ever runs.)
 *
 * Stdout by `outputFormat`: `text` writes only the final assistant answer (trailing newline
 * when non-empty); `json` writes one `{ type: 'result', … }` summary object (or one
 * `{ type: 'error', … }` object when the run failed before a turn); `ndjson` writes the
 * bounded v1 event stream (`session`, events, `final`, and `error` on any non-zero exit).
 */
export async function runExec(options: ExecOptions): Promise<number> {
  const format: ExecOutputFormat = options.outputFormat ?? 'text'
  const includeDeltas = options.includeDeltas === true
  const sink = options.writeOut !== undefined
    ? createWriteOutSink(options.writeOut)
    : createStdoutSink(process.stdout)
  // Text mode writes to an interactive terminal are sanitized: model-emitted CSI/OSC/escape
  // sequences and C0/C1 control bytes (including DEL) are stripped so an answer cannot move
  // the cursor, recolour the shell or hide text. Piped output keeps its bytes verbatim.
  const sanitizeText = format === 'text' && (options.stdoutIsTTY ?? process.stdout.isTTY === true)
  const writeOut = (text: string): void => {
    sink.write(sanitizeText ? sanitizeTtyText(text) : text)
  }
  let secrets: readonly string[] = effectiveSecretValues(options.profile.env)
  const say = (line: string): void => { console.error(redactSecrets(line, secrets)) }
  const scope: RunExecScope = {
    format,
    includeDeltas,
    writeOut,
    say,
    emitEvent(record) {
      if (format !== 'ndjson') return
      writeOut(`${encodeExecEventLine(record, secrets)}\n`)
    },
    secrets: () => secrets,
    setSecrets(values) { secrets = values },
    startedAt: Date.now(),
  }

  if (options.worktree !== undefined) {
    scope.say(`exec: worktree ${options.worktree.reused ? 'reused' : 'created'} ${options.worktree.path} (branch ${options.worktree.branch})`)
  }

  let outcome: ExecOutcome
  try {
    outcome = await runExecInner(options, scope)
  } catch (error) {
    // Release the stdout error listener even if the inner runner itself throws.
    await sink.flush()
    throw error
  }

  let exitCode: number
  if (format === 'text') {
    if (outcome.text.length > 0) writeOut(outcome.text.endsWith('\n') ? outcome.text : `${outcome.text}\n`)
    exitCode = outcome.exitCode
  } else if (format === 'json') {
    if (outcome.hadTurn) {
      // One summary object: `text` is the lossless answer; `error` (when present) is
      // redacted and bounded like any other structured field.
      const record: Record<string, unknown> = {
        type: 'result',
        version: EXEC_EVENT_VERSION,
        sessionId: outcome.sessionId ?? null,
        profile: outcome.profile,
        provider: outcome.provider,
        model: outcome.model,
        effort: outcome.effort,
        cwd: outcome.cwd,
        resumed: outcome.resumed,
        status: outcome.status,
        finishReason: outcome.finishReason ?? null,
        text: outcome.text,
        usage: outcome.usage,
        toolCalls: outcome.toolCalls,
        deniedApprovals: outcome.deniedApprovals,
        durationMs: outcome.durationMs,
      }
      if (outcome.error !== undefined) {
        record.error = truncateExecString(redactSecrets(outcome.error, secrets), MAX_EXEC_FIELD_BYTES).text
      }
      writeOut(`${safeJsonStringify(record)}\n`)
    } else {
      // Merge `process.env` under the profile's env: `execErrorRecord` derives its secret
      // values from the env it is handed, and inherited variables (`DEEPSEEK_API_KEY`,
      // `GITHUB_TOKEN`, …) live in `process.env`, not in the profile env.
      writeOut(`${safeJsonStringify(execErrorRecord(outcome.error ?? 'exec failed', outcome.exitCode, outcome.errorCode, { ...process.env, ...options.profile.env }))}\n`)
    }
    exitCode = outcome.exitCode
  } else {
    // ndjson: terminal `final` bookend (lossless text), then `error` whenever the exit is not 0.
    if (outcome.hadTurn) {
      const finalRecord: Record<string, unknown> = {
        type: 'final',
        sessionId: outcome.sessionId ?? null,
        profile: outcome.profile,
        provider: outcome.provider,
        model: outcome.model,
        effort: outcome.effort,
        cwd: outcome.cwd,
        resumed: outcome.resumed,
        status: outcome.status,
        finishReason: outcome.finishReason ?? null,
        text: outcome.text,
        usage: outcome.usage,
        toolCalls: outcome.toolCalls,
        deniedApprovals: outcome.deniedApprovals,
        durationMs: outcome.durationMs,
      }
      if (outcome.error !== undefined) finalRecord.error = outcome.error
      writeOut(`${encodeExecFinalLine(finalRecord as { type: 'final'; [key: string]: unknown }, secrets)}\n`)
    }
    if (outcome.exitCode !== 0) {
      writeOut(`${encodeExecEventLine({
        type: 'error',
        message: outcome.error ?? 'exec failed',
        code: outcome.errorCode,
        exitCode: outcome.exitCode,
      }, secrets)}\n`)
    }
    exitCode = outcome.exitCode
  }

  // Flush and settle stdout before reporting: a failed final write (EPIPE, ENOSPC, a stream
  // error) makes an otherwise successful run fail with a clean stderr diagnostic.
  await sink.flush()
  if (sink.error !== undefined) {
    say(`exec: failed to write stdout: ${preview(errorMessage(sink.error), 200)}`)
    return exitCode === 0 ? 1 : exitCode
  }
  return exitCode
}

async function runExecInner(options: ExecOptions, scope: RunExecScope): Promise<ExecOutcome> {
  const { format, includeDeltas, say, emitEvent } = scope
  const ndjson = format === 'ndjson'
  const textMode = format === 'text'
  const connectFn = options.connect ?? connect
  const baseOutcome = (patch: Partial<ExecOutcome>): ExecOutcome => ({
    exitCode: 1,
    status: 'error',
    hadTurn: false,
    sessionId: undefined,
    profile: options.profile.dshProfile,
    provider: null,
    model: null,
    effort: null,
    cwd: options.profile.cwd,
    resumed: false,
    finishReason: undefined,
    text: '',
    usage: {},
    toolCalls: 0,
    deniedApprovals: 0,
    durationMs: Math.max(0, Date.now() - scope.startedAt),
    error: undefined,
    errorCode: 'error',
    ...patch,
  })

  if (options.maxTurns !== undefined) {
    try {
      parseExecMaxTurns(String(options.maxTurns))
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      say(message)
      return baseOutcome({ exitCode: 2, status: 'error', error: message, errorCode: 'usage' })
    }
  }

  const toolFilterRequested = options.tools !== undefined || options.disallowedTools !== undefined
  if (toolFilterRequested && options.mode === 'stock') {
    const message = 'exec: --tools/--disallowed-tools require the dsh-tui bridge (the stock sdk-jsonrpc-server cannot enforce tool filters)'
    say(message)
    return baseOutcome({ exitCode: 2, status: 'error', error: message, errorCode: 'tool_filter' })
  }

  // ---- signals, timeout & setup abort (armed BEFORE `connect()`) ---------------------------- //
  // Node does not run `process.on('exit')` on an uncaught SIGINT/SIGTERM/SIGHUP, and a slow
  // `dsh --dump-config` + spawn + initialize must still honour `--timeout` (v0.6.4 M04): the
  // handlers and the absolute deadline are live from here, before the connection starts, so a
  // signal or expiry during boot aborts `connect()` through `signal` and returns the normal
  // aborted (129/130/143) or timeout (124) outcome — which `runExec` turns into the structured
  // `error` record when `--json`/`--output-format ndjson` was asked for.
  let interruptedSignal: NodeJS.Signals | undefined
  let timedOut = false
  let sessionId: string | undefined
  const currentSessionId = (): string => sessionId ?? ''
  let connection: Connection
  let connected = false
  let cancelRequest: Promise<unknown> | undefined
  const cancelTurn = (): void => {
    // Before `connect()` resolves there is no client to cancel on: aborting `setupAbort` is
    // what stops the boot, and `connect()`'s own abort listener kills the child and overlay.
    if (cancelRequest !== undefined || !connected) return
    cancelRequest = connection.client.request(BRIDGE_METHODS.sessionCancel, { sessionId: currentSessionId() }, { signal: AbortSignal.timeout(1500) })
      .catch(() => {
        try { connection.child?.kill?.('SIGTERM') } catch { /* already gone */ }
      })
  }
  const settledTurn = Promise.withResolvers<void>()
  let turnSettled = false
  const finishTurn = (): void => {
    if (turnSettled) return
    turnSettled = true
    settledTurn.resolve()
  }
  /** Cancels the in-flight `connect()` and the session-setup RPCs when a signal or the timeout lands. */
  const setupAbort = new AbortController()
  // A rejection raced against `connect()` so an abort never waits on a caller stub that
  // ignores its signal; `connect()` itself rejects with the same `connectAbortedError()`.
  let rejectSetup: ((error: Error) => void) | undefined
  const setupAbortPromise = new Promise<never>((_, reject) => { rejectSetup = reject })
  // Nothing may await this promise once `connect()` already won the race: keep a late
  // rejection from surfacing as an unhandled one.
  void setupAbortPromise.catch(() => {})
  const onSetupAbort = (): void => { rejectSetup?.(connectAbortedError()) }
  if (setupAbort.signal.aborted) onSetupAbort()
  else setupAbort.signal.addEventListener('abort', onSetupAbort, { once: true })
  const onSignal = (signal: NodeJS.Signals): void => {
    if (interruptedSignal !== undefined || timedOut) return
    interruptedSignal = signal
    setupAbort.abort()
    cancelTurn()
    finishTurn()
  }
  const forceExit = options.exit ?? ((code: number): void => { process.exit(code) })
  const onSigint = (): void => {
    // A second Ctrl-C while the first graceful cancel/teardown is still in flight must not be
    // swallowed: force-exit promptly with the SIGINT code (130). Injectable via `options.exit`
    // so tests can assert it without terminating the runner.
    if (interruptedSignal !== undefined || timedOut) {
      say('exec: forced exit (SIGINT)')
      forceExit(130)
      return
    }
    onSignal('SIGINT')
  }
  const onSigterm = (): void => { onSignal('SIGTERM') }
  const onSighup = (): void => { onSignal('SIGHUP') }
  process.on('SIGINT', onSigint)
  process.on('SIGTERM', onSigterm)
  process.on('SIGHUP', onSighup)
  let timeoutTimer: NodeJS.Timeout | undefined
  if (options.timeoutMs !== undefined && options.timeoutMs > 0) {
    timeoutTimer = setTimeout(() => {
      if (interruptedSignal !== undefined || timedOut) return
      timedOut = true
      setupAbort.abort()
      cancelTurn()
      finishTurn()
    }, options.timeoutMs)
  }
  /** Remove this run's signal listeners, timeout timer and setup-abort listener (every exit path calls this). */
  const detachSignals = (): void => {
    process.off('SIGINT', onSigint)
    process.off('SIGTERM', onSigterm)
    process.off('SIGHUP', onSighup)
    setupAbort.signal.removeEventListener('abort', onSetupAbort)
    if (timeoutTimer !== undefined) {
      clearTimeout(timeoutTimer)
      timeoutTimer = undefined
    }
  }
  /**
   * Close the connection while the signal handlers stay armed, then detach them: a second
   * `Ctrl-C` during a hanging `connection.close()` must still force-exit 130.
   */
  const closeThenDetach = async (): Promise<void> => {
    try {
      await closeQuietly(connection)
    } finally {
      detachSignals()
    }
  }
  /**
   * Outcome for a run interrupted by a signal or the timeout while `connect()` or session
   * setup was still running: cancel (bounded) and close the connection with the signal
   * handlers still armed, then detach them, and return the deterministic exit code
   * (129/130/143 or 124). `undefined` when neither happened.
   */
  const abortedSetupOutcome = async (): Promise<ExecOutcome | undefined> => {
    if (interruptedSignal === undefined && !timedOut) return undefined
    try {
      if (connected) await finishCancel(cancelRequest, connection)
    } finally {
      detachSignals()
    }
    if (interruptedSignal !== undefined) {
      const signal = interruptedSignal
      const message = `exec: turn cancelled (${signal})`
      say(message)
      return baseOutcome({
        exitCode: signalExitCode(signal), status: 'aborted', hadTurn: false,
        ...(sessionId === undefined ? {} : { sessionId }),
        error: message, errorCode: 'aborted',
      })
    }
    const message = 'exec: timed out — the turn was cancelled'
    say(message)
    return baseOutcome({
      exitCode: 124, status: 'timeout', hadTurn: false,
      ...(sessionId === undefined ? {} : { sessionId }),
      error: message, errorCode: 'timeout',
    })
  }

  try {
    const connecting = connectFn({
      profile: options.profile,
      mode: options.mode,
      ...(options.bridgePath === undefined ? {} : { bridgePath: options.bridgePath }),
      ...(options.configOverrides === undefined ? {} : { configOverrides: options.configOverrides }),
      ...(options.additionalWritableRoots === undefined ? {} : { additionalWritableRoots: options.additionalWritableRoots }),
      ...(options.maxTokens === undefined ? {} : { maxTokens: options.maxTokens }),
      signal: setupAbort.signal,
    })
    // If the abort wins the race but the connection still resolves later (a caller stub that
    // ignores its signal), close it instead of leaking a child the run already abandoned.
    void connecting.then(
      late => { if (interruptedSignal !== undefined || timedOut) void closeQuietly(late) },
      () => {},
    )
    connection = await Promise.race([connecting, setupAbortPromise])
  } catch (error) {
    const aborted = await abortedSetupOutcome()
    if (aborted !== undefined) return aborted
    detachSignals()
    const message = `exec failed: ${errorMessage(error)}`
    say(message)
    return baseOutcome({ exitCode: 1, status: 'error', error: message, errorCode: 'connect' })
  }
  connected = true
  scope.setSecrets(effectiveSecretValues(connection.profile.env))
  const client = connection.client
  const route = connection.route ?? { provider: '', model: '' }
  const verbose = options.verbose === true
  const showThinking = options.showThinking === true || verbose

  // ---- native answer format availability ---------------------------------------------------- //
  // A structured answer needs native server-side constraints, carried by the capability-gated
  // `flare/set-answer-format` verb. A profile whose bridge does not advertise it (the dst
  // profile, `--stock`, a vanilla server) cannot honour the request: fail closed with exit 2
  // BEFORE a session is created or resumed, instead of running unconstrained and handing the
  // caller free-form prose for a schema it asked to enforce.
  if (options.answerFormat !== undefined) {
    const advertised = (connection.capabilities as { dshTui?: { methods?: unknown } } | undefined)?.dshTui?.methods
    const methods = Array.isArray(advertised) ? advertised.filter((m): m is string => typeof m === 'string') : []
    if (!methods.includes(FLARE_ANSWER_FORMAT_METHOD)) {
      const message = 'exec: --output-json / --output-schema / --output-lark require a profile supporting native answer constraints (for example, -p flare)'
      say(message)
      await closeThenDetach()
      return baseOutcome({ exitCode: 2, status: 'error', error: message, errorCode: 'answer_format' })
    }
  }

  if (toolFilterRequested) {
    const advertised = (connection.capabilities as { dshTui?: { methods?: unknown } } | undefined)?.dshTui?.methods
    const methods = Array.isArray(advertised) ? advertised.filter((m): m is string => typeof m === 'string') : []
    if (!methods.includes(BRIDGE_METHODS.sessionToolFilter)) {
      const message = 'exec: --tools/--disallowed-tools require a bridge advertising session/tool-filter (this server/profile cannot enforce a tool filter)'
      say(message)
      await closeThenDetach()
      return baseOutcome({ exitCode: 2, status: 'error', error: message, errorCode: 'tool_filter' })
    }
  }

  // Profile-owned NDJSON events (Flare worker forks, DST subagents): the core exec runner
  // knows no profile's notification names, so the active profile — resolved capability-first
  // exactly as the TUI resolves it — supplies a per-run translator.
  let translator: ExecEventTranslator | undefined
  if (ndjson) {
    const methods = (connection.capabilities as { dshTui?: { methods?: string[] } } | undefined)?.dshTui?.methods ?? []
    translator = createExecEventsForProfile({
      bridgeMethods: methods,
      ...(connection.rows === undefined ? {} : { rows: connection.rows }),
      profile: options.profile.dshProfile,
    })
  }
  const emitTranslated = (events: ExecProfileEvent[] | undefined): void => {
    if (events === undefined) return
    for (const event of events) emitEvent(event)
  }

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
  const maxTurnsLimit = options.maxTurns
  let stepsStarted = 0
  let assistantRounds = 0
  let maxTurnsHit = false
  let maxTurnsMessage: string | undefined
  const triggerMaxTurns = (round: number): void => {
    if (maxTurnsHit || maxTurnsLimit === undefined || interruptedSignal !== undefined || timedOut) return
    maxTurnsHit = true
    maxTurnsMessage = `exec: --max-turns ${maxTurnsLimit} reached at round ${round} — the turn was cancelled`
    say(maxTurnsMessage)
    cancelTurn()
    finishTurn()
  }
  /**
   * Per-stream secret redactors for `--include-deltas` (v0.6.4 H05): a credential split across
   * two delta chunks (`TESTSECRET` then `0123456789`, or `sk-` then the rest, or a `Bearer`
   * token) is invisible to a per-chunk pass, so each stream holds its unsafe tail until the
   * match settles and only emits redacted prefixes. `turnState.streamedText` keeps the raw
   * chunks so the final answer stays lossless.
   */
  const reasoningDeltaRedactor: StreamingSecretRedactor = createStreamingSecretRedactor(scope.secrets)
  const textDeltaRedactor: StreamingSecretRedactor = createStreamingSecretRedactor(scope.secrets)
  const emitDelta = (type: 'reasoning_delta' | 'text_delta', text: string): void => {
    if (text.length > 0) emitEvent({ type, text })
  }
  /**
   * Flush both delta streams before a block that supersedes them (`thinking`/`text`), on
   * `turn/end` and on every exit path: buffered safe text is never dropped because a stream
   * ended, and the flushed deltas always precede the committed `thinking`/`text` events.
   */
  const flushDeltaRedactors = (): void => {
    if (!ndjson || !includeDeltas) return
    emitDelta('reasoning_delta', reasoningDeltaRedactor.flush())
    emitDelta('text_delta', textDeltaRedactor.flush())
  }
  let sawRunning = false
  let idleAfterRunning = false
  let sawStreamReasoning = false
  let waitUnknownMethod = false
  let waitFailure: Error | undefined
  let childExited: string | undefined
  let deniedApprovals = 0
  let deniedWorkerActions = 0
  let toolCalls = 0
  const usageTotals: Record<string, number> = {}
  let sawUsage = false
  const seenDeniedResults = new Set<string>()
  /**
   * The call ids of approvals this run rejected. A rejected `approval/request` is itself
   * counted in {@link deniedApprovals}, and the tool result the worker returns for that same
   * call is a second mention of the one denial — never a second denied action.
   */
  const deniedCallIds = new Set<string>()
  /**
   * Remember the call ids one approval request names, so its denial is not counted twice.
   */
  const recordDeniedCallIds = (params: Record<string, any>): void => {
    for (const key of ['callId', 'toolCallId', 'id'] as const) {
      const value = params[key]
      if (typeof value === 'string' && value.length > 0) deniedCallIds.add(value)
    }
  }
  /**
   * Count one worker-side denial (a failed tool result or a progress notice reporting
   * `unsafe action denied`), unless the same denial was already counted as a rejected
   * approval for that call id (`counted: false` still notes it on stderr/NDJSON without
   * touching {@link deniedWorkerActions}).
   */
  const noteWorkerDenial = (key: string, detail: string, counted = true): void => {
    if (seenDeniedResults.has(key)) return
    seenDeniedResults.add(key)
    if (counted) deniedWorkerActions += 1
    say(`exec: ${preview(detail, 160)}`)
    emitEvent({ type: 'warning', source: 'worker_denial', message: detail })
  }

  // ---- session resolution ------------------------------------------------------------------ //
  let resumed = false
  if (options.continueLatest === true) {
    let listing: any
    try {
      listing = await client.request('session/list', { cwd: connection.profile.cwd, limit: 1 }, { signal: setupAbort.signal })
    } catch (error) {
      const aborted = await abortedSetupOutcome()
      if (aborted !== undefined) return aborted
      const message = `exec failed: cannot list sessions: ${errorMessage(error)}`
      say(message)
      await closeThenDetach()
      return baseOutcome({ exitCode: 1, status: 'error', error: message, errorCode: 'session_list' })
    }
    const listedAborted = await abortedSetupOutcome()
    if (listedAborted !== undefined) return listedAborted
    const latest = Array.isArray(listing?.sessions) ? listing.sessions[0] as Record<string, any> | undefined : undefined
    const id = latest !== undefined && typeof latest.sessionId === 'string' && latest.sessionId.length > 0 ? latest.sessionId : undefined
    if (id === undefined) {
      const message = `exec: no previous session for ${connection.profile.cwd}`
      say(message)
      await closeThenDetach()
      return baseOutcome({ exitCode: 1, status: 'error', error: message, errorCode: 'no_session' })
    }
    sessionId = id
    resumed = true
  } else if (options.resumeId !== undefined) {
    try {
      const resolved = await lookupResumeSessionId(options.resumeId, async () =>
        await client.request('session/list', { limit: RESUME_SCAN_LIMIT }, { signal: setupAbort.signal }))
      const aborted = await abortedSetupOutcome()
      if (aborted !== undefined) return aborted
      sessionId = resolved
      resumed = true
    } catch (error) {
      const aborted = await abortedSetupOutcome()
      if (aborted !== undefined) return aborted
      const message = error instanceof Error ? error.message : String(error)
      say(message)
      await closeThenDetach()
      return baseOutcome({ exitCode: 1, status: 'error', error: message, errorCode: 'resume' })
    }
  } else {
    sessionId = randomUUID()
  }

  /**
   * The directory the run actually writes in. For a fresh session that is the profile cwd; for
   * a resumed session it is the live working directory `session/working-directory/get`
   * reports (verified against `--cwd`/`--repo` when one was passed), so the `session`, `final`
   * and `result` records never claim a directory the agent is not working in (v0.6.4 H04).
   */
  let effectiveCwd = connection.profile.cwd
  const startedFields = (): Partial<ExecOutcome> => ({
    sessionId,
    profile: options.profile.dshProfile,
    provider: route.provider ?? null,
    model: route.model ?? null,
    effort: route.reasoningEffort ?? null,
    cwd: effectiveCwd,
    resumed,
  })

  /** The resumed session's live working directory, or `undefined` when the server cannot say. */
  const readSessionCwd = async (): Promise<string | undefined> => {
    try {
      const dir = await client.request('session/working-directory/get', { sessionId }, { signal: setupAbort.signal }) as { cwd?: unknown }
      return typeof dir?.cwd === 'string' && dir.cwd.length > 0 ? dir.cwd : undefined
    } catch {
      return undefined
    }
  }

  /**
   * Reconcile a resumed session's real working directory with the requested one.
   *
   * - No explicit `--cwd`/`--repo`: report whatever directory the session actually uses.
   * - Explicit directory that already matches: report it, nothing to move.
   * - Explicit directory that disagrees (or cannot be read): move the session with
   *   `session/working-directory/set` and re-read; when the verb is unsupported, fails, or
   *   the session still sits elsewhere, fail closed — exit 1 with both directories named and
   *   no `session/query` sent — instead of writing in one checkout while reporting another.
   */
  const verifyResumedCwd = async (): Promise<ExecOutcome | undefined> => {
    const profileCwd = connection.profile.cwd
    const actual = await readSessionCwd()
    const afterRead = await abortedSetupOutcome()
    if (afterRead !== undefined) return afterRead
    if (options.explicitCwd !== true) {
      if (actual !== undefined) effectiveCwd = actual
      return undefined
    }
    if (actual !== undefined && sameDirectory(actual, profileCwd)) {
      effectiveCwd = actual
      return undefined
    }
    try {
      await client.request('session/working-directory/set', { sessionId, path: profileCwd }, { signal: setupAbort.signal })
    } catch { /* unsupported or refused: verified (and failed closed) below */ }
    const afterSet = await abortedSetupOutcome()
    if (afterSet !== undefined) return afterSet
    // The `set` response's echoed path is never trusted as proof of the move (v0.6.5 N14):
    // the session's directory is always re-read independently, so a server that answers
    // `{ cwd: <requested> }` without switching the session still fails closed.
    const verified = await readSessionCwd()
    const afterVerify = await abortedSetupOutcome()
    if (afterVerify !== undefined) return afterVerify
    if (verified !== undefined && sameDirectory(verified, profileCwd)) {
      effectiveCwd = verified
      return undefined
    }
    const located = verified ?? actual
    const message = located === undefined
      ? `exec: cannot verify the working directory of resumed session ${String(sessionId)} against ${profileCwd}`
      : `exec: resumed session ${String(sessionId)} is in ${located}, not ${profileCwd} (session/working-directory/set is unsupported or refused)`
    say(message)
    await closeThenDetach()
    return baseOutcome({ exitCode: 1, status: 'error', ...startedFields(), error: message, errorCode: 'cwd' })
  }

  const startSession = async (): Promise<ExecOutcome | undefined> => {
    const failWith = async (message: string, errorCode: string): Promise<ExecOutcome> => {
      await closeThenDetach()
      return baseOutcome({ exitCode: 1, status: 'error', ...startedFields(), error: message, errorCode })
    }
    if (resumed) {
      try {
        await client.request('session/resume', {
          sessionId,
          ...(options.permission === undefined ? {} : { permissionMode: options.permission }),
        }, { signal: setupAbort.signal })
        const aborted = await abortedSetupOutcome()
        if (aborted !== undefined) return aborted
      } catch (error) {
        const aborted = await abortedSetupOutcome()
        if (aborted !== undefined) return aborted
        if (options.permission !== undefined && isUnknownMethodError(error)) {
          const message = `exec: --permission on a resumed session needs session/resume permissionMode support: ${errorMessage(error)}`
          say(message)
          return await failWith(message, 'resume')
        }
        const message = `exec failed: cannot resume session ${String(sessionId)}: ${errorMessage(error)}`
        say(message)
        return await failWith(message, 'resume')
      }
      // A resumed session already carries `--permission` through `permissionMode` above; it
      // never calls `session/set-permission`. Its working directory is verified before
      // anything is dispatched so a conflicting `--cwd`/`--repo` fails closed.
      return await verifyResumedCwd()
    }
    if (options.permission === undefined) return undefined
    try {
      await client.request(BRIDGE_METHODS.sessionSetPermission, { sessionId, preset: options.permission }, { signal: setupAbort.signal })
      const aborted = await abortedSetupOutcome()
      if (aborted !== undefined) return aborted
      return undefined
    } catch (error) {
      const aborted = await abortedSetupOutcome()
      if (aborted !== undefined) return aborted
      const message = isUnknownMethodError(error)
        ? `exec: --permission needs the dsh-tui bridge (this server does not implement session/set-permission): ${errorMessage(error)}`
        : `exec failed: cannot apply --permission ${JSON.stringify(options.permission)}: ${errorMessage(error)}`
      say(message)
      return await failWith(message, 'permission')
    }
  }
  const startOutcome = await startSession()
  if (startOutcome !== undefined) return startOutcome

  // Apply the capability-gated tool filter before prompt 1: a profile whose bridge
  // advertises session/tool-filter validated and installs the restriction on the live
  // agent (DSH and Flare alike). Any failure fails closed; no prompt is sent.
  if (toolFilterRequested) {
    try {
      const filter: Record<string, unknown> = { sessionId }
      if (options.tools !== undefined) filter.allow = [...options.tools]
      if (options.disallowedTools !== undefined) filter.deny = [...options.disallowedTools]
      const applied = await client.request(BRIDGE_METHODS.sessionToolFilter, filter, { signal: setupAbort.signal }) as { tools?: unknown }
      const allowed = Array.isArray(applied?.tools)
        ? applied.tools.filter((name): name is string => typeof name === 'string')
        : undefined
      if (allowed === undefined) throw new Error('the bridge returned no tools list')
      if (verbose) say(`exec: tools ${allowed.length === 0 ? '(none)' : allowed.join(', ')}`)
    } catch (error) {
      const aborted = await abortedSetupOutcome()
      if (aborted !== undefined) return aborted
      const message = `exec: cannot enforce tool filter: ${errorMessage(error)}`
      say(message)
      await closeThenDetach()
      return baseOutcome({ exitCode: 2, status: 'error', ...startedFields(), error: message, errorCode: 'tool_filter' })
    }
    const filterAborted = await abortedSetupOutcome()
    if (filterAborted !== undefined) return filterAborted
  }

  // Apply the native answer format before prompt 1: the capability was checked right after
  // connecting, so this verb is advertised and the provider stores the format for the session
  // (it rides every following turn's `StartTurn` as `answer_constraint` plus a `[OUTPUT
  // FORMAT]` user-delta instruction, and is dropped when the session closes).
  if (options.answerFormat !== undefined) {
    try {
      await client.request(FLARE_ANSWER_FORMAT_METHOD, { sessionId, format: options.answerFormat }, { signal: setupAbort.signal })
    } catch (error) {
      const aborted = await abortedSetupOutcome()
      if (aborted !== undefined) return aborted
      const message = `exec failed: cannot apply the answer format (${options.answerFormat.kind}): ${errorMessage(error)}`
      say(message)
      await closeThenDetach()
      return baseOutcome({ exitCode: 1, status: 'error', ...startedFields(), error: message, errorCode: 'answer_format' })
    }
    const formatAborted = await abortedSetupOutcome()
    if (formatAborted !== undefined) return formatAborted
  }
  const setupAborted = await abortedSetupOutcome()
  if (setupAborted !== undefined) return setupAborted

  if (textMode && options.printSessionId === true) say(`session_id: ${sessionId}`)

  // Opening bookend of the NDJSON stream, once the session is known.
  emitEvent({
    type: 'session',
    sessionId: String(sessionId),
    profile: options.profile.dshProfile,
    provider: route.provider ?? null,
    model: route.model ?? null,
    effort: route.reasoningEffort ?? null,
    cwd: effectiveCwd,
    resumed,
  })

  // ---- notification handling --------------------------------------------------------------- //
  client.onNotification((method, params) => {
    const p = (params ?? {}) as Record<string, any>
    if (p.sessionId !== sessionId) return
    // Profile-owned progress streams translate first (the core names none of them).
    emitTranslated(translator?.notification?.(method, p))
    if (method === BRIDGE_STREAM_NOTIFICATION) {
      const chunk = (p.chunk ?? {}) as Record<string, any>
      if (chunk.type === 'reasoning-delta' && typeof chunk.text === 'string' && chunk.text.length > 0) {
        sawStreamReasoning = true
        if (showThinking) writeReasoning(chunk.text)
        if (ndjson && includeDeltas) emitDelta('reasoning_delta', reasoningDeltaRedactor.push(chunk.text))
      } else if (chunk.type === 'text-delta' && typeof chunk.text === 'string' && chunk.text.length > 0) {
        turnState.streamedText += chunk.text
        if (ndjson && includeDeltas) emitDelta('text_delta', textDeltaRedactor.push(chunk.text))
      }
      return
    }
    if (method === 'dsh-tui/worker-progress') {
      // Only a worker's own notice/nudge/error message can report a safety denial: `output`
      // carries a `Run` command's stdout, `reasoning`/`thinking` the model's streamed prose,
      // and `tool`/`tool-done` the call's argument summary — all arbitrary text where the
      // phrase `unsafe action denied` is content, not a denial.
      const phase = typeof p.phase === 'string' ? p.phase : ''
      const noticePhase = phase === 'notice' || phase === 'nudge' || phase === 'error'
      const texts = noticePhase
        ? [p.summary, p.message, p.text].filter((value): value is string => typeof value === 'string' && value.length > 0)
        : []
      if (texts.some(text => UNSAFE_ACTION_DENIED.test(text))) {
        const callId = typeof p.callId === 'string' ? p.callId : ''
        const counted = callId.length === 0 || !deniedCallIds.has(callId)
        noteWorkerDenial(
          `notice:${callId}:${String(p.toolId ?? '')}:${String(p.tool ?? '')}:${texts.join(' ').slice(0, 80)}`,
          texts.find(text => UNSAFE_ACTION_DENIED.test(text)) ?? 'unsafe action denied',
          counted,
        )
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
        case 'turn/start': {
          const turn = numberField(data.turn)
          emitEvent({ type: 'turn_started', ...(turn === undefined ? {} : { turn }) })
          break
        }
        case 'step/start': {
          if (maxTurnsLimit !== undefined) {
            stepsStarted += 1
            if (stepsStarted > maxTurnsLimit) {
              triggerMaxTurns(stepsStarted)
              break
            }
          }
          const turn = numberField(data.turn)
          const step = numberField(data.step ?? data.round)
          emitEvent({ type: 'step_started', ...(turn === undefined ? {} : { turn }), ...(step === undefined ? {} : { step }) })
          break
        }
        case 'assistant/message': {
          if (maxTurnsHit) break
          if (maxTurnsLimit !== undefined) {
            assistantRounds += 1
            if (assistantRounds > maxTurnsLimit) {
              triggerMaxTurns(assistantRounds)
              break
            }
          }
          const blocks = Array.isArray(data.message?.content) ? data.message.content as Array<Record<string, any>> : []
          turnState.sawAssistantMessage = true
          turnState.lastText = blocks
            .filter(block => block?.type === 'text')
            .map(block => String(block.text ?? ''))
            .join('')
          const reasoning = blocks
            .filter(block => block?.type === 'reasoning')
            .map(block => String(block.thinking ?? block.text ?? ''))
            .join('')
          const step = stepUsage(data.usage)
          if (step !== undefined) {
            accumulateUsage(usageTotals, step)
            sawUsage = true
          }
          // Flush the delta streams before the committed blocks supersede them: whatever the
          // redactors still held is emitted (redacted) ahead of `thinking`/`text`.
          flushDeltaRedactors()
          if (ndjson) {
            if (reasoning.trim().length > 0) emitEvent({ type: 'thinking', text: reasoning })
            if (turnState.lastText.length > 0) emitEvent({ type: 'text', text: turnState.lastText })
            emitEvent({ type: 'step_completed', ...(step === undefined ? {} : { usage: step }) })
          }
          if (showThinking) {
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
        case 'tool/call': {
          toolCalls += 1
          emitEvent({
            type: 'tool_call',
            callId: String(data.callId ?? ''),
            name: String(data.name ?? 'tool'),
            arguments: String(data.arguments ?? ''),
          })
          if (verbose) say(`exec: tool ${String(data.name ?? '?')} ${preview(String(data.arguments ?? ''), 120)}`)
          break
        }
        case 'tool/result': {
          const text = toolResultText(data)
          const failed = data.error !== undefined || data.message?.isError === true
          const message = (data.message ?? {}) as Record<string, any>
          emitEvent({
            type: 'tool_result',
            callId: String(message.toolCallId ?? data.callId ?? ''),
            name: String(data.name ?? message.name ?? 'tool'),
            isError: failed,
            output: text,
          })
          if (verbose) say(`exec: result ${failed ? 'error' : 'ok'} ${String(data.name ?? 'tool')} ${preview(text, 120)}`)
          // A worker safety denial is a FAILED tool result whose text reports it: a successful
          // result (a read of a file that happens to contain the prose phrase, a scout's pin)
          // is content, never a denial. And a call whose approval this run already rejected is
          // the same denial again — noted once, counted once.
          if (failed && UNSAFE_ACTION_DENIED.test(text)) {
            const callId = String(message.toolCallId ?? data.callId ?? data.callID ?? '')
            const counted = callId.length === 0 || !deniedCallIds.has(callId)
            const key = `result:${callId}:${preview(text, 60)}`
            noteWorkerDenial(key, text, counted)
          }
          break
        }
        case 'turn/end': {
          turnState.lastReason = reasonKind(data.reason)
          const turn = numberField(data.turn)
          // The turn is over: flush any delta text still held back before the bookend.
          flushDeltaRedactors()
          emitEvent({
            type: 'turn_completed',
            ...(turn === undefined ? {} : { turn }),
            ...(turnState.lastReason === undefined ? {} : { reason: turnState.lastReason }),
          })
          if (verbose) {
            say(`exec: turn ${data.turn === undefined ? '' : String(data.turn)} ended (${turnState.lastReason ?? 'unknown'})`.replace('  ', ' '))
          }
          break
        }
        case 'error': {
          const message = data.message ?? data.error?.message ?? data.reason ?? 'session error'
          emitEvent({ type: 'warning', source: 'session', message: typeof message === 'string' ? message : JSON.stringify(message) })
          break
        }
        default:
          break
      }
      emitTranslated(translator?.sessionEvent?.(event))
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
      // The tool result of this same call reports the denial a second time; remember the call
      // id so it is noted once and counted once.
      recordDeniedCallIds(p)
      const name = typeof p.toolName === 'string' && p.toolName.length > 0 ? p.toolName : 'action'
      const rawReason = typeof p.reason === 'string' ? p.reason : undefined
      const reason = rawReason === undefined ? '' : preview(approvalReasonForDisplay(rawReason), 140)
      say(`exec: approval denied: ${name}${reason.length === 0 ? '' : ` — ${reason}`}`)
      emitEvent({
        type: 'approval_denied',
        toolName: name,
        ...(rawReason === undefined || rawReason.length === 0 ? {} : { reason: rawReason }),
      })
      return { outcome: 'rejected' }
    }
    if (method === 'user-question/ask') {
      const questions = Array.isArray(p.questions) ? p.questions as Array<Record<string, any>> : []
      const question = typeof questions[0]?.question === 'string' ? questions[0].question : ''
      say(`exec: user question cancelled: ${preview(question, 140) || 'no question text'}`)
      emitEvent({ type: 'warning', source: 'user_question', message: question.length > 0 ? question : 'user question cancelled' })
      return { cancelled: true }
    }
    throw new Error(`unhandled server request ${method}`)
  })

  // (signal handlers and the timeout timer were armed before `connect()` — they cover the
  // boot, session setup and the turn itself; `abortedSetupOutcome` stops the run whenever one
  // of them lands before the prompt reaches the server.)

  const outcomeFields = (): Partial<ExecOutcome> => ({
    ...startedFields(),
    toolCalls,
    deniedApprovals: deniedApprovals + deniedWorkerActions,
    usage: sawUsage ? { ...usageTotals } : {},
    durationMs: Math.max(0, Date.now() - scope.startedAt),
  })

  const currentTurnResult = (): { text: string; finishReason: string | undefined } => {
    const text = turnState.completed?.finalResponse !== undefined
      ? turnState.completed.finalResponse
      : (turnState.sawAssistantMessage ? turnState.lastText : turnState.streamedText)
    return { text, finishReason: turnState.completed?.finishReason ?? turnState.lastReason }
  }

  const maxTurnsOutcome = async (hadTurn: boolean): Promise<ExecOutcome> => {
    await finishCancel(cancelRequest, connection)
    // Deterministic max-turns outcome: report the partial answer accepted within the cap,
    // with no provider finishReason (events arriving after the cap was hit are not trusted
    // to describe a completed turn).
    const partialText = turnState.sawAssistantMessage ? turnState.lastText : turnState.streamedText
    const fields: Partial<ExecOutcome> = {
      ...outcomeFields(),
      hadTurn,
      text: partialText,
    }
    const message = maxTurnsMessage ?? `exec: --max-turns ${String(options.maxTurns)} reached — the turn was cancelled`
    if (options.allowTruncated === true) {
      return baseOutcome({ exitCode: 0, status: 'max_turns', ...fields, errorCode: 'max_turns' })
    }
    return baseOutcome({ exitCode: 1, status: 'max_turns', ...fields, error: message, errorCode: 'max_turns' })
  }

  // A signal (or the timeout) that landed during the last setup awaits must stop the run
  // before the prompt ever reaches the server.
  const preQueryAborted = await abortedSetupOutcome()
  if (preQueryAborted !== undefined) return preQueryAborted

  try {
    let querySent = false
    try {
      querySent = true
      // The query carries the setup signal (v0.6.4 M05): a server that acknowledges
      // `session/cancel` but never resolves the query must not pin `--timeout` open — the
      // abort rejects this await and the timeout/aborted outcome below closes the run.
      await client.request('session/query', {
        sessionId,
        contentBlocks: [{ type: 'text', text: options.prompt }, ...(options.images ?? [])],
      }, { signal: setupAbort.signal })
    } catch (error) {
      // A cancel or close triggered by a signal / timeout rejects the in-flight query: the
      // signal's exit code (or 124) is the answer, not a generic runtime failure.
      if (interruptedSignal !== undefined) {
        const signal = interruptedSignal
        await finishCancel(cancelRequest, connection)
        return baseOutcome({
          exitCode: signalExitCode(signal), status: 'aborted', hadTurn: querySent,
          ...outcomeFields(), error: `exec: turn cancelled (${signal})`, errorCode: 'aborted',
        })
      }
      if (timedOut) {
        await finishCancel(cancelRequest, connection)
        return baseOutcome({
          exitCode: 124, status: 'timeout', hadTurn: querySent,
          ...outcomeFields(), error: 'exec: timed out — the turn was cancelled', errorCode: 'timeout',
        })
      }
      if (maxTurnsHit) return await maxTurnsOutcome(querySent)
      if (childExited !== undefined) {
        const message = `exec failed: dsh child exited (${childExited}) before the turn completed`
        say(message)
        return baseOutcome({ exitCode: 1, status: 'error', hadTurn: querySent, ...outcomeFields(), error: message, errorCode: 'child_exit' })
      }
      const message = `exec failed: ${errorMessage(error)}`
      say(message)
      const detail = connection.diagnostics().slice(0, 8).join('\n')
      if (verbose && detail.length > 0) say(`diagnostics:\n${detail}`)
      return baseOutcome({ exitCode: 1, status: 'error', hadTurn: querySent, ...outcomeFields(), error: message, errorCode: 'query' })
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
      const signal = interruptedSignal
      say(`exec: turn cancelled (${signal})`)
      await finishCancel(cancelRequest, connection)
      return baseOutcome({
        exitCode: signalExitCode(signal), status: 'aborted', hadTurn: true,
        ...outcomeFields(), error: `exec: turn cancelled (${signal})`, errorCode: 'aborted',
      })
    }
    if (timedOut) {
      say('exec: timed out — the turn was cancelled')
      await finishCancel(cancelRequest, connection)
      return baseOutcome({
        exitCode: 124, status: 'timeout', hadTurn: true,
        ...outcomeFields(), error: 'exec: timed out — the turn was cancelled', errorCode: 'timeout',
      })
    }
    if (maxTurnsHit) return await maxTurnsOutcome(true)
    if (childExited !== undefined) {
      const message = `exec failed: dsh child exited (${childExited}) before the turn completed`
      say(message)
      return baseOutcome({ exitCode: 1, status: 'error', hadTurn: true, ...outcomeFields(), error: message, errorCode: 'child_exit' })
    }
    if (waitFailure !== undefined) {
      const message = `exec failed: ${waitFailure.message}`
      say(message)
      return baseOutcome({ exitCode: 1, status: 'error', hadTurn: true, ...outcomeFields(), error: message, errorCode: 'agent_error' })
    }

    const { text: finalText, finishReason } = currentTurnResult()
    const finished = (): Partial<ExecOutcome> => ({
      ...outcomeFields(),
      hadTurn: true,
      text: finalText,
      finishReason,
    })

    const denied = deniedApprovals + deniedWorkerActions
    if (denied > 0 && options.allowDenied !== true) {
      if (verbose) say(`exec: ${denied} action(s) were denied during the turn`)
      const message = 'unsafe action denied (pass --yes or --allow-unsafe to allow automatically)'
      say(message)
      return baseOutcome({ exitCode: 1, status: 'denied', ...finished(), error: message, errorCode: 'denied' })
    }
    const allowTruncated = options.allowTruncated === true
    if (rawFinishIsComplete(finishReason)) {
      return baseOutcome({ exitCode: 0, status: 'ok', ...finished(), errorCode: 'ok' })
    }
    if (allowTruncated && rawFinishIsTruncated(finishReason)) {
      return baseOutcome({ exitCode: 0, status: 'truncated', ...finished(), errorCode: 'truncated' })
    }
    let message: string
    if (rawFinishIsTruncated(finishReason)) {
      message = `exec: the answer was truncated (finish=${String(finishReason)}) — pass --allow-truncated to treat it as success`
      say(message)
      return baseOutcome({ exitCode: 1, status: 'truncated', ...finished(), error: message, errorCode: 'truncated' })
    }
    if (finishReason === undefined || finishReason.length === 0) {
      message = 'exec: the turn ended without a finish reason — the answer may be incomplete'
    } else {
      message = `exec: the turn ended incomplete (finish=${finishReason})`
    }
    say(message)
    return baseOutcome({ exitCode: 1, status: 'error', ...finished(), error: message, errorCode: 'incomplete' })
  } finally {
    // Every exit path from here — success, timeout, signal, child exit, denied, incomplete —
    // emits whatever safe delta text the redactors still hold before `final`/`error`.
    flushDeltaRedactors()
    // Keep the signal handlers armed until the final close settles, so a second Ctrl-C can
    // still force-exit 130 while `connection.close()` hangs.
    try {
      if (cancelRequest === undefined) await closeQuietly(connection)
    } finally {
      detachSignals()
    }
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
