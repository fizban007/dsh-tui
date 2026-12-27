/**
 * Conversation export: render a session's transcript as Markdown (`/export [path]`) and
 * write it to disk.
 *
 * Profile-agnostic: everything the core knows how to render is rendered here, and a
 * profile adds its own bits through `ProfileExtension.exportToolDetails` and
 * `exportCustomItem`. Nothing here knows a profile by name, and the only imports from
 * outside `src/core/` are type-only (the profile seam), so there is no import cycle.
 *
 * The output is meant to be read in any Markdown viewer: every piece of user, model or
 * tool text is fenced with a backtick run strictly longer than any run it contains, so a
 * reply that itself contains a fenced code block cannot break the export.
 */
import { chmodSync, existsSync, mkdirSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import type { ProfileExtension } from '../profiles/types.js'
import { stateDir } from '../state/paths.js'
import type { Item, SessionState, ShellItem, ToolCallItem, ToolResultItem } from './session.js'
import { diffLines } from './tools.js'

/** Options for {@link exportSessionMarkdown}. */
export interface ExportOptions {
  /** The active profile: adds its own tool details and renders its own items. */
  profile?: ProfileExtension
  /** Export timestamp written into the header (defaults to now). */
  exportedAt?: Date
  /** Applied to the finished Markdown (e.g. to scrub secrets before anything touches disk). */
  redact?: (text: string) => string
}

/** What {@link writeSessionExport} reports back. */
export type ExportWriteResult =
  | { ok: true; path: string; bytes: number }
  | { ok: false; error: string }

/** Monotonic counter so two exports in the same millisecond never share a temp name. */
let writeSequence = 0

function pad2(value: number): string {
  return String(value).padStart(2, '0')
}

/** The first eight safe characters of a session id, or `session` when there are none. */
function safeShortId(sessionId: string): string {
  const cleaned = String(sessionId ?? '').replace(/[^A-Za-z0-9._-]/g, '_').replace(/^_+|_+$/g, '')
  const short = cleaned.length > 8 ? cleaned.slice(0, 8) : cleaned
  return short.length > 0 ? short : 'session'
}

/**
 * The default export filename: `dsh-session-<shortId>-<YYYYMMDD-HHMMSS>.md`.
 *
 * The timestamp is UTC, so the name of an export never depends on the machine's timezone
 * and two exports taken at the same instant compare equal.
 */
export function defaultExportFilename(state: SessionState, now: Date = new Date()): string {
  const stamp = `${now.getUTCFullYear()}${pad2(now.getUTCMonth() + 1)}${pad2(now.getUTCDate())}`
    + `-${pad2(now.getUTCHours())}${pad2(now.getUTCMinutes())}${pad2(now.getUTCSeconds())}`
  return `dsh-session-${safeShortId(state.sessionId)}-${stamp}.md`
}

/** The longest run of backticks in `text` (0 when there is none). */
function longestBacktickRun(text: string): number {
  let longest = 0
  for (const match of String(text ?? '').matchAll(/`+/g)) longest = Math.max(longest, match[0].length)
  return longest
}

/**
 * A backtick fence strictly longer than any run of backticks inside `text` (at least 3),
 * so a block that itself contains a fenced code block still nests correctly.
 */
export function markdownFence(text: string): string {
  return '`'.repeat(Math.max(3, longestBacktickRun(text) + 1))
}

/** A fenced code block around `text`, with the opening fence tagged with `language`. */
function fencedBlock(text: string, language = 'text'): string {
  const body = text.endsWith('\n') ? text.slice(0, -1) : text
  const fence = markdownFence(body)
  return `${fence}${language}\n${body}\n${fence}`
}

/** One inline code span, choosing a backtick run that cannot be closed by the content. */
function inlineCode(text: string): string {
  const value = String(text ?? '').replace(/\s+/g, ' ').trim()
  const fence = '`'.repeat(longestBacktickRun(value) + 1)
  // CommonMark strips one leading and trailing space, which is what makes content that
  // starts or ends with a backtick (or is empty) survive.
  const pad = value.length === 0 || value.startsWith('`') || value.endsWith('`') ? ' ' : ''
  return `${fence}${pad}${value}${pad}${fence}`
}

/** A short human duration: `240ms`, `4.2s`, `2m 05s`. */
function formatDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return '0s'
  if (ms < 1000) return `${Math.round(ms)}ms`
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`
  const seconds = Math.round(ms / 1000)
  return `${Math.floor(seconds / 60)}m ${pad2(seconds % 60)}s`
}

function numberText(value: number): string {
  return Number.isFinite(value) ? Math.max(0, Math.trunc(value)).toLocaleString('en-US') : '0'
}

/** Last request's context occupancy: used / window (percent) plus remaining headroom. */
function contextSummary(state: SessionState): string | undefined {
  const usage = state.usage
  if (usage === undefined) return undefined
  const prompt = (usage.inputTokens ?? 0) + (usage.cacheReadTokens ?? 0)
  const window = state.contextWindow
  if (window !== undefined && Number.isFinite(window) && window > 0) {
    const percent = Math.round(100 * prompt / window)
    const remaining = Math.max(0, window - prompt)
    return `${numberText(prompt)} / ${numberText(window)} (${percent}%) · ${numberText(remaining)} remaining`
  }
  return `${numberText(prompt)} tokens`
}

/** Last request's KV-cache split plus the session's cumulative hit rate. */
function cacheSummary(state: SessionState): string | undefined {
  const usage = state.usage
  if (usage === undefined) return undefined
  const fresh = usage.inputTokens ?? 0
  const cached = usage.cacheReadTokens ?? 0
  const prompt = fresh + cached
  const hit = prompt > 0 ? Math.round(100 * cached / prompt) : 0
  let line = `fresh ${numberText(fresh)} · cached ${numberText(cached)} · hit ${hit}%`
  const totals = state.sessionUsage
  if (totals !== undefined && totals.requests > 0) {
    const sessionPrompt = totals.freshInputTokens + totals.cacheReadTokens
    const sessionHit = sessionPrompt > 0 ? Math.round(100 * totals.cacheReadTokens / sessionPrompt) : 0
    line += ` · session hit ${sessionHit}% across ${totals.requests} request${totals.requests === 1 ? '' : 's'}`
  }
  return line
}

/** Tokens: the last request, plus the session total when requests have been counted. */
function tokensSummary(state: SessionState): string | undefined {
  const usage = state.usage
  const totals = state.sessionUsage
  const parts: string[] = []
  if (usage !== undefined) {
    const prompt = (usage.inputTokens ?? 0) + (usage.cacheReadTokens ?? 0)
    parts.push(`last in ${numberText(prompt)} · out ${numberText(usage.outputTokens ?? 0)}`)
  }
  if (totals !== undefined && totals.requests > 0) {
    const totalIn = totals.freshInputTokens + totals.cacheReadTokens
    parts.push(
      `total in ${numberText(totalIn)} (${numberText(totals.cacheReadTokens)} cached, ${numberText(totals.freshInputTokens)} fresh)`
      + ` · out ${numberText(totals.outputTokens)} across ${totals.requests} request${totals.requests === 1 ? '' : 's'}`,
    )
  }
  return parts.length === 0 ? undefined : parts.join(' · ')
}

/** Tool arguments: pretty-printed JSON when they parse as an object/array, else verbatim. */
function formatArgs(raw: string): string | undefined {
  const trimmed = raw.trim()
  if (trimmed.length === 0) return undefined
  try {
    const parsed: unknown = JSON.parse(trimmed)
    if (parsed !== null && typeof parsed === 'object') return fencedBlock(JSON.stringify(parsed, null, 2), 'json')
  } catch {
    /* not JSON: fell through to the verbatim fence */
  }
  return fencedBlock(trimmed)
}

function toolCallSection(
  call: ToolCallItem,
  result: ToolResultItem | undefined,
  state: SessionState,
  profile: ProfileExtension | undefined,
): string {
  const parts: string[] = [`### Tool: ${inlineCode(call.name)}`]
  const meta: string[] = []
  if (result === undefined) {
    meta.push('**Status:** no result recorded')
  } else {
    const statusBits = [result.status === 'ok' ? 'ok' : 'error']
    if (result.durationMs !== undefined) statusBits.push(formatDuration(result.durationMs))
    meta.push(`**Status:** ${statusBits.join(' · ')}`)
    if (result.errorText !== undefined && result.errorText.trim().length > 0) {
      meta.push(`**Error:** ${result.errorText.trim()}`)
    }
  }
  // Two trailing spaces are a Markdown hard break: each metadata line stays its own line.
  parts.push(meta.join('  \n'))
  const args = formatArgs(call.args)
  if (args !== undefined) parts.push(`**Arguments:**\n\n${args}`)
  if (result !== undefined && result.output.length > 0) {
    parts.push(`**Output:**\n\n${fencedBlock(result.output)}`)
  }
  if (result !== undefined && result.diffs !== undefined && result.diffs.length > 0) {
    const diffs: string[] = []
    for (const file of result.diffs) {
      const rows = diffLines(file.oldText, file.newText)
        .map(line => `${line.type === 'add' ? '+' : line.type === 'del' ? '-' : ' '}${line.text}`)
      diffs.push(`#### ${inlineCode(file.path)}\n\n${fencedBlock(rows.join('\n'), 'diff')}`)
    }
    parts.push(diffs.join('\n\n'))
  }
  const extra = profile?.exportToolDetails?.(call, result, state)
  if (typeof extra === 'string' && extra.trim().length > 0) parts.push(extra.trim())
  return parts.join('\n\n')
}

function shellSection(item: ShellItem): string {
  const parts: string[] = [`### Local shell: ${inlineCode(`!${item.command}`)}`]
  const statusBits: string[] = [item.status]
  if (typeof item.exitCode === 'number') statusBits.push(`exit ${item.exitCode}`)
  if (item.signal !== undefined && item.signal !== null && item.signal.length > 0) statusBits.push(`signal ${item.signal}`)
  if (item.durationMs !== undefined) statusBits.push(formatDuration(item.durationMs))
  const meta: string[] = [`**Status:** ${statusBits.join(' · ')}`]
  if (item.cwd.length > 0) meta.push(`**Cwd:** ${inlineCode(item.cwd)}`)
  if (item.error !== undefined && item.error.length > 0) meta.push(`**Error:** ${item.error}`)
  parts.push(meta.join('  \n'))
  if (item.output.length > 0) parts.push(`**Output:**\n\n${fencedBlock(item.output)}`)
  else if (item.status !== 'running') parts.push('_No output._')
  if (item.truncated === true) parts.push('_Output was truncated by the local shell._')
  return parts.join('\n\n')
}

function turnEndSection(item: Extract<Item, { kind: 'turn-end' }>): string {
  const bits = [item.outcome]
  if (item.reason !== undefined && item.reason.length > 0) bits.push(item.reason)
  if (item.durationMs !== undefined) bits.push(formatDuration(item.durationMs))
  return `---\n\n_${bits.join(' · ')}_`
}

/**
 * The whole conversation as Markdown: a title and metadata block, then every item of the
 * transcript in order.
 *
 * Skipped on purpose: the banner, slash commands, info cards and tool results whose call
 * is not in the transcript (nothing to attribute them to). Warnings and errors survive as
 * block quotes; reasoning folds into a `<details>` block; `profile` hooks add what the
 * core cannot know (a profile's own items, extra detail for its own tools).
 */
export function exportSessionMarkdown(state: SessionState, opts: ExportOptions = {}): string {
  const profile = opts.profile
  const exportedAt = opts.exportedAt ?? new Date()
  const title = state.title.replace(/\s+/g, ' ').trim()
  const heading = title.length > 0 ? title : `Session ${safeShortId(state.sessionId)}`

  const metadata: string[] = [
    `- **Session:** ${inlineCode(state.sessionId)}`,
    `- **Profile:** ${state.profile} (dsh profile ${state.dshProfile})`,
    `- **Model:** ${state.route.model} · ${state.route.reasoningEffort ?? 'default'} · ${state.route.provider}`,
    `- **Cwd:** ${inlineCode(state.cwd)}`,
    `- **Exported:** ${exportedAt.toISOString()}`,
  ]
  const context = contextSummary(state)
  if (context !== undefined) metadata.push(`- **Context:** ${context}`)
  const cache = cacheSummary(state)
  if (cache !== undefined) metadata.push(`- **KV cache:** ${cache}`)
  const tokens = tokensSummary(state)
  if (tokens !== undefined) metadata.push(`- **Tokens:** ${tokens}`)
  const preset = state.preset
  if (preset !== undefined && preset.length > 0) metadata.push(`- **Preset:** ${preset}`)

  const results = new Map<string, ToolResultItem>()
  for (const item of state.items) {
    if (item.kind === 'tool-result' && item.callId.length > 0 && !results.has(item.callId)) {
      results.set(item.callId, item)
    }
  }

  const sections: string[] = []
  for (const item of state.items) {
    switch (item.kind) {
      case 'user':
        sections.push(`## User\n\n${item.text}`)
        break
      case 'assistant':
        sections.push(`## Assistant\n\n${item.text}`)
        break
      case 'reasoning':
        if (item.text.trim().length > 0) {
          sections.push(`<details>\n<summary>Thinking</summary>\n\n${item.text}\n\n</details>`)
        }
        break
      case 'tool-call':
        sections.push(toolCallSection(item, results.get(item.callId), state, profile))
        break
      case 'shell':
        sections.push(shellSection(item))
        break
      case 'turn-end':
        sections.push(turnEndSection(item))
        break
      case 'notice':
        if (item.style === 'warn' || item.style === 'err') {
          sections.push(`> **${item.style}:** ${item.text}`)
        }
        break
      default: {
        // Profile-owned items (or anything else the core does not render): let the active
        // profile describe it, or skip it.
        const custom = profile?.exportCustomItem?.(item, state)
        if (typeof custom === 'string' && custom.trim().length > 0) sections.push(custom.trim())
        break
      }
    }
  }

  const header = `# ${heading}\n\n${metadata.join('\n')}`
  const body = [header, ...sections].join('\n\n')
  const markdown = `${body}\n`
  return typeof opts.redact === 'function' ? opts.redact(markdown) : markdown
}

/**
 * Where a `/export` without an explicit path writes: `$XDG_STATE_HOME/dsh-tui/exports`
 * (falling back to `~/.local/state/dsh-tui/exports`), NOT the session's working directory.
 *
 * A transcript is a record of the session, not source: exporting it into `cwd` would put
 * it in front of the rewind checkpoints (a `/rewind` would then restore or delete a file
 * the model never wrote) and, in a git checkout, in front of `git status` and `/diff`.
 */
export function defaultExportsDir(env: NodeJS.ProcessEnv = process.env): string {
  return join(stateDir(env), 'exports')
}

/**
 * Resolve where an export goes: `~/` expansion, relative to `cwd`, or the default file
 * under {@link defaultExportsDir} when no path was given at all.
 */
function resolveExportPath(rawPath: string | undefined, cwd: string, fallbackName: string, env: NodeJS.ProcessEnv): string {
  const trimmed = typeof rawPath === 'string' ? rawPath.trim() : ''
  if (trimmed.length === 0) return join(defaultExportsDir(env), fallbackName)
  const home = typeof env.HOME === 'string' && env.HOME.length > 0 ? env.HOME : homedir()
  if (trimmed === '~') return home
  if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) return join(home, trimmed.slice(2))
  return isAbsolute(trimmed) ? trimmed : join(cwd, trimmed)
}

/** Whether `path` is an existing directory (following symlinks); false on any error. */
function isExistingDirectory(path: string): boolean {
  try {
    return existsSync(path) && statSync(path).isDirectory()
  } catch {
    return false
  }
}

/**
 * A raw path whose final segment is `.` or `..` (`out/.`, `out/..`, `.`, `..`), checked on
 * the text the user typed: `resolve()` would collapse that segment away, so `out/.` would
 * otherwise turn into a regular file named `out` inside the cwd.
 */
const TRAILING_DOT_SEGMENT = /(?:^|[/\\])\.{1,2}$/

/**
 * Why an explicit `/export <path>` destination cannot be written, when it names a
 * directory: the raw path ends with a path separator (`notes/`, `~/public_html/`, `~/`) or
 * with a `.`/`..` segment (`out/.`, `out/..`), or the resolved path is an existing
 * directory. Writing there would attempt the atomic rename onto a directory and fail with
 * a raw `EISDIR`/`ENOTDIR` after a temp file was written, so the destination is refused up
 * front with a clear message and nothing is created.
 */
function directoryDestinationError(rawPath: string | undefined, target: string): string | undefined {
  const trimmed = typeof rawPath === 'string' ? rawPath.trim() : ''
  if (trimmed.length === 0) return undefined
  const trailingSeparator = trimmed.endsWith('/') || trimmed.endsWith('\\')
  const trailingDotSegment = TRAILING_DOT_SEGMENT.test(trimmed)
  if (!trailingSeparator && !trailingDotSegment && !isExistingDirectory(target)) return undefined
  return `Cannot export to directory: ${resolve(target)}`
}

/**
 * The directories `mkdirSync(dir, { recursive: true })` would create, shallowest first.
 * A directory that already exists is never in the list: it belongs to the user.
 */
function missingDirectories(dir: string): string[] {
  const missing: string[] = []
  let current = resolve(dir)
  for (;;) {
    if (existsSync(current)) break
    missing.unshift(current)
    const parent = dirname(current)
    if (parent === current) break
    current = parent
  }
  return missing
}

/**
 * Write exported Markdown to disk. Never throws.
 *
 * An explicit path is resolved against `cwd` (`~/` expands to the home directory); with
 * no path the file lands in {@link defaultExportsDir} so an export never mixes with the
 * session's working tree. The parent directory is created when missing. The write is
 * atomic — a private temp file in the destination directory, then a rename — and the
 * finished file is tightened to `0600` (best effort), since a transcript may quote
 * environment content.
 *
 * Directory permissions are only ever tightened on directories dsh-tui owns: the default
 * exports directory and directories this call creates. An existing user-specified parent
 * (`./`, `~/public_html` at `0755`, …) keeps the mode it had — exporting a transcript is
 * not a reason to change the permissions of someone's directory.
 */
export function writeSessionExport(
  markdown: string,
  rawPath: string | undefined,
  cwd: string,
  fallbackName: string,
  env: NodeJS.ProcessEnv = process.env,
): ExportWriteResult {
  try {
    const target = resolveExportPath(rawPath, cwd, fallbackName, env)
    // A directory destination is refused before anything is created: the rename onto a
    // directory would otherwise fail with a raw EISDIR/ENOTDIR after the temp file was
    // written (and its path would surface in the error).
    const notAFile = directoryDestinationError(rawPath, target)
    if (notAFile !== undefined) return { ok: false, error: notAFile }
    const dir = dirname(target)
    // Which directories this call is about to create, before creating them: only those
    // (and the default exports directory itself) may be set to 0700 below.
    const created = missingDirectories(dir)
    if (created.length > 0) mkdirSync(dir, { recursive: true, mode: 0o700 })
    const tighten = new Set(created)
    if (resolve(dir) === resolve(defaultExportsDir(env))) tighten.add(resolve(dir))
    for (const ownedDir of tighten) {
      try {
        chmodSync(ownedDir, 0o700)
      } catch {
        /* best effort: a directory we cannot chmod is not a failed export */
      }
    }
    const temp = join(dir, `.dsh-export.${process.pid}.${Date.now()}.${++writeSequence}.tmp`)
    try {
      writeFileSync(temp, markdown, { encoding: 'utf8', flag: 'wx', mode: 0o600 })
      renameSync(temp, target)
    } catch (error) {
      try {
        unlinkSync(temp)
      } catch {
        /* the temp file may never have been created */
      }
      throw error
    }
    try {
      chmodSync(target, 0o600)
    } catch {
      /* best effort: the mode on create already covers a fresh file */
    }
    return { ok: true, path: target, bytes: Buffer.byteLength(markdown, 'utf8') }
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) }
  }
}
