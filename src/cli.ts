#!/usr/bin/env node
import { existsSync, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { envHome, expandHome, resolveAddDirs, resolveProfile } from './config.js'
import { VERSION } from './version.js'
// Every subcommand module is imported dynamically inside its own branch (below), so a run
// loads only the graph it needs: `dst --version` / `help` load no subcommand at all,
// `setup` / `update` load no dsh connection code, and `exec` never reaches the TUI stack.
import type { ExecAnswerFormat, ExecAnswerFormatFlags, ExecImageBlock, ExecOutputFormat } from './commands/exec.js'
import type { SetupProfileName } from './commands/setup.js'
import { effectiveSecretValues, redactSecrets, urlHasCredentials } from './core/redact.js'
import { enableCompileCache } from './dsh/spawn.js'
import type { ConnectionMode } from './dsh/connection.js'
import type { ConfigOverrides } from './types.js'

// Turn on Node's V8 compile cache before any subcommand module graph loads (and forward
// the same directory to the spawned `dsh` through `dshProcessEnv`). `enableCompileCache`
// is silent about an unwritable directory and a no-op when NODE_DISABLE_COMPILE_CACHE is
// set or NODE_COMPILE_CACHE already names one, so a sandboxed launch never fails here.
enableCompileCache()

const USAGE = `dst — a small, terminal-native TUI for the DeepSeek Harness

Usage:
  dst [dir] [-w [name]] [options]      interactive UI in dir (default: current directory)
  dst tui [--] <prompt...> [options]   interactive UI with an initial prompt ("dst tui ." sets cwd)
  dst -i <prompt> [options]            interactive UI with an initial prompt
  dst probe [options]                 connect, report route/capabilities/diagnostics, exit
  dst raw [options] <prompt...>       send one prompt and print raw notifications
  dst exec [options] [prompt...]      headless one-shot: final answer on stdout, diagnostics on stderr
  dst doctor [--json]                 offline environment, profile and terminal diagnostics
  dst setup [options]                 install the dsh-tui and flare profiles into DSH_HOME
  dst update [options]                upgrade dsh-tui to the latest release
  dst completions <bash|zsh|fish>     print a shell completion script for dst and dsh-tui

Options:
  -p, --profile <name>  launch profile (configured [profiles.<name>] or ad-hoc dsh profile; order: this flag, $DSH_TUI_PROFILE, config default, dsh-tui)
  --provider <name>     override provider route
  -m, --model <name>    override model
  -e, --effort <name>   override reasoning effort
  --cwd <dir>           workspace directory (default: positional [dir] or current directory)
  --repo <dir>          alias for --cwd (not with dst update, which uses --repo as a URL)
  --add-dir <dir>       grant an extra writable directory to the sandbox (repeatable)
  --max-tokens <n>      per-turn generation budget forwarded to dsh (positive integer)
  --dsh-home <dir>      DSH_HOME for the child (default: $DSH_HOME or ~/.dsh)
  --stock               use the stock sdk-jsonrpc-server instead of the dsh-tui bridge
  --json                machine-readable output
  --yes                 answer approval requests with allowed-once in raw mode
  --allow-truncated     raw: exit 0 when the answer was truncated (length/max-tokens)
  --overlay             print the generated overlay
  --inline              use the inline scrollback UI instead of the fullscreen TUI
  --fullscreen          use the fullscreen TUI (default; cannot be combined with --inline)
  -c, --continue        continue the most recent session in this directory
  --resume [id|title]   resume a session by id or title; with no argument, open the resume picker
  --fork [id|title]     fork a stored session at startup and resume the child (bare forks the newest
                        session in this directory; with --resume [id|title], forks that session)
  -i, --initial-prompt <prompt>  start the interactive UI with an initial prompt (dispatched after
                        --resume/-c/--fork startup selection; not with a positional tui prompt)
  -w, --worktree [name] run in a git worktree under $XDG_STATE_HOME/dsh-tui/worktrees/<repo>/<name>
                        (branch dst/<name>; reuses an existing worktree, never deletes it; a
                        name is generated when omitted; use -- before a prompt if omitting it)
  --worktree-ref <ref>  base ref/start point for a newly created worktree (requires -w/--worktree;
                        ignored safely when an existing worktree is reused)
  -V, --version         print the version
  --help                show this help

Setup options (dst setup):
  --flare-url <url>     flare server endpoint written into the generated flare profile (no user:pass@)
  --only <name>         install only one profile: dsh-tui or flare
  --force               replace a profile that already exists
  --dsh-home <dir>      DSH_HOME to install into (default: $DSH_HOME or ~/.dsh)
  --json                print the install summary as JSON

Update options (dst update):
  --check               report whether an update is available without changing anything
  --ref <tag|branch>    update to a specific tag or branch (default: the latest vX.Y.Z tag)
  --repo <url>          repository to update from (no user:pass@ on http(s); default: package.json repository)
  --force               reinstall even when already on the latest version
  --json                print the result as JSON

Doctor options (dst doctor):
  --dsh-home <dir>      DSH_HOME to inspect (default: $DSH_HOME or ~/.dsh)
  --json                print the structured report as JSON

Exec options (dst exec):
  --prompt-file <path>  read the prompt from a file (not with positional words or "-")
  -                     as the prompt: read stdin verbatim (piped stdin is also read when no words are given)
  --image <path>        attach an image (PNG, JPEG, WebP or GIF; repeatable; max 16 MiB each)
  --resume <id|title>   resume a stored session by id or title (mutually exclusive with -c/--continue)
  -c, --continue        continue the most recent session for this workspace directory
  --permission <preset> permission preset applied before prompt 1 (read-only, workspace-write, danger-full-access)
  --yes                 auto-approve every approval request (allowed-once); distinct from --allow-unsafe
  --allow-denied        exit 0 even when an action was denied during the turn
  --allow-truncated     exit 0 when the answer was truncated or cut off by --max-turns
  --max-turns <n>       cancel the turn after n assistant/model rounds (status max_turns; exit 1, or 0 with --allow-truncated)
  --tools <list>        allow only these tools (comma-separated, repeatable; requires the bridge)
  --disallowed-tools <list>  deny these tools (comma-separated, repeatable; requires the bridge)
  -w, --worktree [name] run in a git worktree (branch dst/<name>; generated when omitted)
  --worktree-ref <ref>  base ref for a newly created worktree (requires -w/--worktree)
  --timeout <duration>  cancel the turn after 30s / 2m / 5000ms / plain seconds (exit 124)
  --verbose             stream tool and reasoning progress to stderr
  --show-thinking       stream reasoning to stderr
  --print-session-id    write "session_id: <id>" to stderr (text mode) so scripts can resume it
  --output-format <text|json|ndjson>  stdout format: final answer (default), one JSON summary, or an NDJSON event stream
  --json                alias for --output-format ndjson (mutually exclusive with --output-format text|json)
  --include-deltas      ndjson: also stream reasoning_delta and text_delta events
  --output-json         native structured output: the server constrains the answer to a JSON object
  --output-schema <path|->  native structured output: constrain the answer to a JSON Schema object
  --output-lark <path>  native structured output: constrain the answer to a Lark grammar
                        (mutually exclusive; require a profile with native answer constraints, e.g. -p flare)
  Exit codes: 0 success (or --allow-truncated on truncated/max-turns), 1 runtime/turn/denial/incomplete/truncated/max-turns,
              2 usage/unsupported filter, 124 timeout, 129/130/143 signals

Flare profile options:
  --allow-unsafe        auto-approve flagged flare actions (flare-agent.allowUnsafe)
  --no-agents-md        skip repository AGENTS.md in the flare prompt (flare-agent.loadAgentsMd)
  --url <url>           flare server endpoint (llm-flare.baseURL; no user:pass@)

Config overrides are written into the temporary overlay patch, which is applied last,
and only for profile rows the dsh profile actually mounts (the rest are reported as
ignored in /status, /diag and probe).
`

function packageRoot(): string {
  let dir = dirname(fileURLToPath(import.meta.url))
  for (let depth = 0; depth < 8; depth++) {
    if (existsSync(join(dir, 'package.json'))) return dir
    const parent = dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  return dirname(fileURLToPath(import.meta.url))
}

function resolveConnectionMode(stock: boolean): { mode: ConnectionMode; bridgePath?: string } {
  if (stock) return { mode: 'stock' }
  const bridgePath = join(packageRoot(), 'dist', 'dsh-tui-bridge.mjs')
  if (existsSync(bridgePath)) return { mode: 'bridge', bridgePath }
  return { mode: 'stock' }
}

/** The flags that map onto per-row profile config (`OverlayOptions.configOverrides`). */
export interface OverrideFlagValues {
  'allow-unsafe'?: boolean
  'no-agents-md'?: boolean
  url?: string
}

/**
 * Turn the flare config flags into per-row config overrides. The overlay writes an
 * override only for a row id the composed profile actually has, so these are safe to
 * pass on any profile: on a dsh profile without `flare-agent`/`llm-flare` they are reported
 * as ignored rather than written as a stray row.
 */
export function configOverridesFromFlags(values: OverrideFlagValues): ConfigOverrides | undefined {
  const overrides: ConfigOverrides = {}
  const flareAgent: Record<string, unknown> = {}
  if (values['allow-unsafe'] === true) flareAgent.allowUnsafe = true
  if (values['no-agents-md'] === true) flareAgent.loadAgentsMd = false
  if (Object.keys(flareAgent).length > 0) overrides['flare-agent'] = flareAgent
  const url = typeof values.url === 'string' ? values.url.trim() : ''
  if (url.length > 0) overrides['llm-flare'] = { baseURL: url }
  return Object.keys(overrides).length === 0 ? undefined : overrides
}

/**
 * Largest `--max-tokens` accepted: `max_output_tokens` is a uint32 on the Helios wire, so
 * `4294967296` wraps to `0` there and the server silently applies its own default
 * (v0.6.4 L05).
 */
export const MAX_MAX_TOKENS = 0xffffffff

/**
 * Parse a `--max-tokens <n>` value: a positive safe integer up to {@link MAX_MAX_TOKENS},
 * the same rule the SDK server enforces on `initialize` (`maxTokens must be a positive safe
 * integer`). Rejecting it here turns a typo into exit 2 before `dsh` is spawned instead of a
 * protocol error mid-handshake.
 */
export function parseMaxTokens(raw: string): number {
  const trimmed = String(raw ?? '').trim()
  const value = /^[0-9]+$/.test(trimmed) ? Number(trimmed) : Number.NaN
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new Error(`--max-tokens needs a positive integer (got ${JSON.stringify(String(raw ?? ''))})`)
  }
  if (value > MAX_MAX_TOKENS) {
    throw new Error(`--max-tokens must be at most ${MAX_MAX_TOKENS} (uint32; got ${value})`)
  }
  return value
}

export interface CwdFlagValues {
  cwd?: string
  repo?: string
  /** Positional launch directory (`.` or another existing directory), resolved to a path. */
  directory?: string
  /** True when the positional launch directory was literally `.`: an explicit --cwd/--repo wins. */
  directoryIsDot?: boolean
}

/**
 * Resolve the workspace-directory flags for one command.
 *
 * `--repo <dir>` is a clean alias for `--cwd <dir>` everywhere except `dst update`, where
 * `--repo` names the update source URL. Giving both `--cwd` and `--repo` is a usage error
 * rather than a silent last-one-wins, and the aliased directory is checked to exist before
 * `dsh` spawns so `resolveProfile` never fails with a confusing "cwd" message for `--repo`.
 *
 * A positional launch directory (`dst .`, `dst /path/to/repo`, `dst tui .`) sets the
 * workspace like `--cwd`. An explicit `--cwd`/`--repo` wins over a bare `.` (a launcher may
 * append `.` to an invocation that already passed one), while an explicit flag plus a
 * different positional directory is rejected as conflicting.
 *
 * @param values the parsed `--cwd` / `--repo` values
 * @param command the resolved subcommand (`'update'` keeps `--repo` as its URL)
 * @returns the directory to use, or `undefined` for the default
 */
export function resolveCwdFlag(values: CwdFlagValues, command: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  if (command === 'update') return values.cwd
  let explicit = values.cwd
  if (values.repo !== undefined) {
    if (values.repo.trim().length === 0) throw new Error('--repo needs a directory path')
    if (values.cwd !== undefined) throw new Error('choose either --cwd or --repo (they name the same workspace directory)')
    const dir = resolve(expandHome(values.repo, env))
    if (!existsSync(dir) || !statSync(dir).isDirectory()) {
      throw new Error(`--repo ${JSON.stringify(values.repo)} does not exist or is not a directory`)
    }
    explicit = dir
  }
  if (values.directory === undefined) return explicit
  if (explicit !== undefined) {
    if (values.directoryIsDot === true) return explicit
    const explicitResolved = resolve(expandHome(explicit, env))
    const positionalResolved = resolve(expandHome(values.directory, env))
    if (explicitResolved === positionalResolved) return explicit
    throw new Error('choose either --cwd/--repo or a positional directory (they name the same workspace directory)')
  }
  return resolve(expandHome(values.directory, env))
}

/** The CLI subcommands: a token naming one is never taken as a `--resume` session id. */
const SUBCOMMANDS = new Set(['tui', 'probe', 'raw', 'exec', 'setup', 'update', 'doctor', 'completions'])

/**
 * Interpret one positional token as a launch directory: `.` always names the current
 * directory, and any other path names a directory only when it resolves to an existing
 * directory (following symlinks). A bare subcommand name is never a directory argument,
 * so `dst setup` runs the subcommand even when a `setup/` directory exists in cwd; use a
 * path-qualified form (`./setup`, `/abs/path/setup`) to launch in that directory instead.
 *
 * @returns `path.resolve(arg)` for a directory argument, or `undefined` for anything else
 * (a typo'd command or a missing path, which the caller still rejects as unknown).
 */
export function resolveLaunchDirectory(arg: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  if (arg.length === 0) return undefined
  if (SUBCOMMANDS.has(arg) || arg === 'help') return undefined
  const resolved = resolve(expandHome(arg, env))
  try {
    if (arg === '.' || statSync(resolved).isDirectory()) return resolved
  } catch {
    // Missing or unreadable path: not a directory argument.
  }
  return undefined
}

/** Flags that consume the token after them, so their value is never a positional word. */
const VALUE_FLAGS = new Set([
  '-p', '--profile', '--provider', '-m', '--model', '-e', '--effort', '--cwd', '--dsh-home',
  '--url', '--flare-url', '--only', '--ref', '--repo',
  '--add-dir', '--max-tokens', '--max-turns', '--tools', '--disallowed-tools',
  '--prompt-file', '--image', '--permission', '--timeout', '--output-format',
  '--output-schema', '--output-lark',
  '-i', '--initial-prompt', '--worktree-ref',
])

/**
 * Boolean flags that stay flags even after a `raw` prompt has begun: `dst raw "fix it"
 * --yes` is a scripted invocation, not a prompt that mentions `--yes`.
 */
const BOOLEAN_FLAGS = new Set([
  '--stock', '--json', '--yes', '--overlay', '--help', '-V', '--version', '--inline', '--fullscreen',
  '-c', '--continue', '--allow-unsafe', '--no-agents-md', '--force', '--check',
  '--allow-truncated', '--allow-denied', '--verbose', '--show-thinking', '--print-session-id',
  '--include-deltas', '--output-json',
])

/** The option table `parseArgs` parses. */
const CLI_OPTIONS = {
  profile: { type: 'string', short: 'p' },
  provider: { type: 'string' },
  model: { type: 'string', short: 'm' },
  effort: { type: 'string', short: 'e' },
  cwd: { type: 'string' },
  'dsh-home': { type: 'string' },
  stock: { type: 'boolean', default: false },
  json: { type: 'boolean', default: false },
  yes: { type: 'boolean', default: false },
  'allow-truncated': { type: 'boolean', default: false },
  overlay: { type: 'boolean', default: false },
  help: { type: 'boolean', default: false },
  version: { type: 'boolean', short: 'V', default: false },
  inline: { type: 'boolean', default: false },
  fullscreen: { type: 'boolean', default: false },
  continue: { type: 'boolean', short: 'c', default: false },
  'initial-prompt': { type: 'string', short: 'i' },
  'worktree-ref': { type: 'string' },
  'allow-unsafe': { type: 'boolean', default: false },
  'no-agents-md': { type: 'boolean', default: false },
  url: { type: 'string' },
  'flare-url': { type: 'string' },
  only: { type: 'string' },
  force: { type: 'boolean', default: false },
  check: { type: 'boolean', default: false },
  ref: { type: 'string' },
  repo: { type: 'string' },
  'add-dir': { type: 'string', multiple: true },
  'max-tokens': { type: 'string' },
  'max-turns': { type: 'string' },
  tools: { type: 'string', multiple: true },
  'disallowed-tools': { type: 'string', multiple: true },
  'prompt-file': { type: 'string' },
  image: { type: 'string', multiple: true },
  permission: { type: 'string' },
  timeout: { type: 'string' },
  verbose: { type: 'boolean', default: false },
  'show-thinking': { type: 'boolean', default: false },
  'print-session-id': { type: 'boolean', default: false },
  'allow-denied': { type: 'boolean', default: false },
  'output-format': { type: 'string' },
  'include-deltas': { type: 'boolean', default: false },
  'output-json': { type: 'boolean', default: false },
  'output-schema': { type: 'string' },
  'output-lark': { type: 'string' },
} as const

/**
 * Split the tokens of a `raw` prompt region (everything from the first prompt word on) into
 * the option arguments `parseArgs` should still see and the prompt words that stay literal.
 *
 * A known flag stays a flag (`raw "fix it" --yes` is the scripted invocation it looks like),
 * while every other token — prompt words, a `--resume`/`--resume=` the prompt happens to
 * mention, anything past the `--` sentinel — stays prompt text, in order.
 */
function partitionRawTail(tokens: string[]): { options: string[]; prompt: string[] } {
  const options: string[] = []
  const prompt: string[] = []
  for (let index = 0; index < tokens.length; index++) {
    const token = tokens[index] ?? ''
    if (token === '--') {
      // The sentinel ends our flags: everything after it is prompt text, exactly as written.
      prompt.push(...tokens.slice(index + 1))
      break
    }
    // `--flag=value` names the flag before its `=`, so the table matches either spelling.
    const eq = token.startsWith('--') ? token.indexOf('=') : -1
    const name = eq > 0 ? token.slice(0, eq) : token
    if (BOOLEAN_FLAGS.has(name)) {
      options.push(token)
      continue
    }
    if (VALUE_FLAGS.has(name)) {
      options.push(token)
      if (eq < 0) {
        const value = tokens[index + 1]
        if (value !== undefined) {
          options.push(value)
          index++
        }
      }
      continue
    }
    prompt.push(token)
  }
  return { options, prompt }
}

/**
 * Where a prompt region begins in the extracted `args`: the first non-flag word after the
 * `raw` or `exec` subcommand and its options (`args.length` when the command is neither or
 * no prompt word has appeared). Everything from there on is prompt text — a flag-shaped
 * word in the prompt (`raw explain the --resume flag`, `exec explain the --timeout flag`)
 * has to reach the prompt, not the option parser.
 */
function rawPromptStart(args: string[]): number {
  let command: string | undefined
  for (let index = 0; index < args.length; index++) {
    const arg = args[index] ?? ''
    // Past the sentinel `parseArgs` stops looking for options anyway.
    if (arg === '--') return args.length
    if (arg.startsWith('-')) {
      if (VALUE_FLAGS.has(arg)) index++
      continue
    }
    if (command === undefined) {
      command = arg
      if (command !== 'raw' && command !== 'exec') return args.length
      continue
    }
    return index
  }
  return args.length
}

/**
 * Whether the token after an optional-value flag (`-w`/`--worktree`, `--resume`, `--fork`)
 * is that flag's value. A literal `.` stays a positional launch directory (`dst --resume .`,
 * `dst --fork .`, `dst -w .`), as do flag-like tokens and subcommand names.
 */
function isOptionalFlagValue(next: string | undefined): next is string {
  return next !== undefined && next !== '.' && !next.startsWith('-') && !SUBCOMMANDS.has(next)
}

/**
 * `--resume` without an id opens the picker; `--resume <id>` or `--resume=<id>` resumes
 * directly. A `--resume` value that names a subcommand is not a session id (`--resume raw
 * hi` asks for the picker and leaves `raw hi` alone); a literal `.` is a launch directory
 * (`dst --resume .`), not a session id. Everything from `--` onward — and everything after
 * a `raw` prompt begins (`raw explain the --resume flag`) — is passed through verbatim:
 * past those points the words belong to the prompt rather than to our flags.
 */
export function extractResume(argv: string[]): { args: string[]; resumeId?: string; resumePicker: boolean } {
  const args: string[] = []
  let resumeId: string | undefined
  let resumePicker = false
  let subcommand: string | undefined
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index] ?? ''
    if (arg === '--') {
      args.push(...argv.slice(index))
      break
    }
    // A `raw` or `exec` prompt has begun: every remaining token is prompt text, even one
    // that looks like one of our flags (`exec explain the --resume flag`). An explicit `-`
    // stdin marker starts the prompt region the same way.
    if ((subcommand === 'raw' || subcommand === 'exec') && (arg === '-' || !arg.startsWith('-'))) {
      args.push(...argv.slice(index))
      break
    }
    if (arg === '--resume') {
      const next = argv[index + 1]
      if (isOptionalFlagValue(next)) {
        resumeId = next
        index++
      } else {
        resumePicker = true
      }
      continue
    }
    if (arg.startsWith('--resume=')) {
      const value = arg.slice('--resume='.length)
      if (value.length > 0) resumeId = value
      else resumePicker = true
      continue
    }
    args.push(arg)
    // A value-taking flag's argument belongs to the flag: it is not the subcommand and not
    // the first prompt word.
    if (VALUE_FLAGS.has(arg)) {
      const value = argv[index + 1]
      if (value !== undefined) {
        args.push(value)
        index++
      }
      continue
    }
    if (subcommand === undefined && !arg.startsWith('-')) subcommand = arg
  }
  return { args, ...(resumeId === undefined ? {} : { resumeId }), resumePicker }
}

/**
 * Extract the optional `--fork` selection before `parseArgs`.
 *
 * `--fork` alone forks the most recent session in the workspace; `--fork <id-or-title>`
 * and `--fork=<id-or-title>` name the stored session to fork. A following token that
 * starts with `-`, names a subcommand, or is the literal launch directory `.` is not a
 * fork target, so `--fork --resume abc` leaves `--resume abc` for {@link extractResume}
 * and bare `--fork` for the newest session. Everything from `--` onward and everything
 * after a `raw`/`exec` prompt begins passes through verbatim.
 */
export function extractFork(argv: string[]): { args: string[]; forkRequested: boolean; forkTarget?: string } {
  const args: string[] = []
  let forkRequested = false
  let forkTarget: string | undefined
  let subcommand: string | undefined
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index] ?? ''
    if (arg === '--') {
      args.push(...argv.slice(index))
      break
    }
    if ((subcommand === 'raw' || subcommand === 'exec') && (arg === '-' || !arg.startsWith('-'))) {
      args.push(...argv.slice(index))
      break
    }
    if (arg === '--fork') {
      forkRequested = true
      const next = argv[index + 1]
      if (isOptionalFlagValue(next)) {
        forkTarget = next
        index++
      }
      continue
    }
    if (arg.startsWith('--fork=')) {
      forkRequested = true
      const value = arg.slice('--fork='.length)
      if (value.length > 0) forkTarget = value
      continue
    }
    args.push(arg)
    if (VALUE_FLAGS.has(arg)) {
      const value = argv[index + 1]
      if (value !== undefined) {
        args.push(value)
        index++
      }
      continue
    }
    if (subcommand === undefined && !arg.startsWith('-')) subcommand = arg
  }
  return { args, forkRequested, ...(forkTarget === undefined ? {} : { forkTarget }) }
}

export interface ExtractedWorktree {
  args: string[]
  worktree?: { name?: string }
}

/**
 * Extract the optional `-w` / `--worktree [name]` selection before `parseArgs`.
 *
 * Like `--resume`, the name is optional: a following non-flag token that is not a subcommand
 * and not the literal launch directory `.` is taken as the name; otherwise the name is
 * generated later. `--worktree=name` works too. Everything from `--` onward, and everything
 * after a `raw`/`exec` prompt begins, passes through verbatim (a prompt that mentions `-w`
 * is prompt text). `--resume` and its value stay attached as an option pair so extractResume
 * still sees them.
 */
export function extractWorktree(argv: string[]): ExtractedWorktree {
  const args: string[] = []
  let worktree: { name?: string } | undefined
  let subcommand: string | undefined
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index] ?? ''
    if (arg === '--') {
      args.push(...argv.slice(index))
      break
    }
    if ((subcommand === 'raw' || subcommand === 'exec') && (arg === '-' || !arg.startsWith('-'))) {
      args.push(...argv.slice(index))
      break
    }
    if (arg === '-w' || arg === '--worktree') {
      const next = argv[index + 1]
      if (isOptionalFlagValue(next)) {
        worktree = { name: next }
        index++
      } else {
        worktree = {}
      }
      continue
    }
    if (arg.startsWith('--worktree=')) {
      const value = arg.slice('--worktree='.length)
      worktree = value.length > 0 ? { name: value } : {}
      continue
    }
    if (arg.startsWith('-w=')) {
      const value = arg.slice('-w='.length)
      worktree = value.length > 0 ? { name: value } : {}
      continue
    }
    // `--resume` is extracted in a second pass; keep its optional value attached here so it
    // is not mistaken for the subcommand or the start of a raw/exec prompt.
    if (arg === '--resume') {
      args.push(arg)
      const next = argv[index + 1]
      if (isOptionalFlagValue(next)) {
        args.push(next)
        index++
      }
      continue
    }
    if (arg.startsWith('--resume=')) {
      args.push(arg)
      continue
    }
    args.push(arg)
    if (VALUE_FLAGS.has(arg)) {
      const value = argv[index + 1]
      if (value !== undefined) {
        args.push(value)
        index++
      }
      continue
    }
    if (subcommand === undefined && !arg.startsWith('-')) subcommand = arg
  }
  return { args, ...(worktree === undefined ? {} : { worktree }) }
}

/**
 * Parse CLI argv: the option values, the ordered positionals (the `raw` prompt words
 * included), the positionals that came after the `--` sentinel (literal prompt text),
 * the `--resume` extraction and the optional `-w/--worktree` selection.
 * `parseArgs` may throw — {@link main} turns that into the usage message and exit 2.
 */
export function parseCliArgs(argv: string[]) {
  const worktree = extractWorktree(argv)
  const resume = extractResume(worktree.args)
  const fork = extractFork(resume.args)
  // A `raw` prompt may itself contain a flag-shaped word (`raw explain the --resume flag`):
  // those tokens are prompt text. Only the part before the prompt is option-parsed, and the
  // prompt region is split so a known flag after it still parses (`raw "fix it" --yes`) while
  // everything else stays literal prompt text, in order.
  const promptStart = rawPromptStart(fork.args)
  const { options, prompt } = partitionRawTail(fork.args.slice(promptStart))
  const optionArgs = [...fork.args.slice(0, promptStart), ...options]
  const parsed = parseArgs({
    args: optionArgs,
    allowPositionals: true,
    options: CLI_OPTIONS,
  })
  const positionals = [...parsed.positionals, ...prompt]
  // Tokens past the first `--` sentinel are never options; remember the trailing literal
  // positionals so `dst tui -- .` can pass the literal prompt "." while `dst tui .` treats
  // `.` as the working directory.
  const sentinel = optionArgs.indexOf('--')
  const literalCount = sentinel < 0 ? 0 : optionArgs.length - sentinel - 1
  const literalPositionals = literalCount === 0 ? [] : positionals.slice(-literalCount)
  const worktreeRef = typeof parsed.values['worktree-ref'] === 'string' ? parsed.values['worktree-ref'] : undefined
  const worktreeSelection = worktree.worktree === undefined
    ? undefined
    : {
        ...worktree.worktree,
        ...(worktreeRef === undefined ? {} : { ref: worktreeRef }),
      }
  return {
    values: parsed.values,
    positionals,
    literalPositionals,
    resume: { ...resume, args: fork.args },
    ...(fork.forkRequested
      ? { fork: fork.forkTarget === undefined ? {} : { target: fork.forkTarget } }
      : {}),
    ...(worktreeSelection === undefined ? {} : { worktree: worktreeSelection }),
  }
}

/**
 * Resolve the interactive initial prompt from `-i/--initial-prompt` or positional words
 * after an explicit `tui` subcommand.
 *
 * Bare `dst <typo>` stays an unknown-command error: positional words only name a prompt
 * after the explicit `tui` subcommand (`dst tui fix the tests`, `dst tui -- "fix the tests"`),
 * joined with single spaces. `-i`/`--initial-prompt` is interactive-UI only and cannot be
 * combined with a positional `tui` prompt; a blank prompt is rejected.
 */
export function resolveInitialPrompt(
  command: string,
  positionals: readonly string[],
  flagValue: string | undefined,
): string | undefined {
  if (flagValue !== undefined && command !== 'tui') {
    throw new Error('-i/--initial-prompt is supported only for the interactive UI (dst -i <prompt> or dst tui <prompt>)')
  }
  const tuiWords = command === 'tui' ? positionals.slice(1) : []
  if (flagValue !== undefined && tuiWords.length > 0) {
    throw new Error('choose either -i/--initial-prompt or a positional prompt after "dst tui" (not both)')
  }
  if (flagValue !== undefined) {
    const prompt = flagValue.trim()
    if (prompt.length === 0) throw new Error('-i/--initial-prompt needs a non-empty prompt')
    return prompt
  }
  if (command === 'tui' && tuiWords.length > 0) {
    const prompt = tuiWords.join(' ').trim()
    if (prompt.length === 0) throw new Error('dst tui needs a non-empty prompt')
    return prompt
  }
  return undefined
}

/**
 * Whether raw argv asked `dst exec` for structured output (`--json` or
 * `--output-format json|ndjson`). Used before `parseArgs` has run, so a parse failure still
 * answers with a JSON `error` object on stdout when the caller expected a JSON stream.
 */
/** The first positional token of raw argv — the subcommand — skipping flags and their values. */
function argvSubcommand(argv: readonly string[]): string | undefined {
  const cleaned = extractWorktree([...argv]).args
  for (let index = 0; index < cleaned.length; index += 1) {
    const token = cleaned[index] ?? ''
    if (token === '--') return cleaned[index + 1]
    if (token.startsWith('-')) {
      // A value-taking flag's argument belongs to the flag, not the subcommand position.
      if (VALUE_FLAGS.has(token)) index += 1
      continue
    }
    return token
  }
  return undefined
}

function argvWantsExecJsonError(argv: readonly string[]): boolean {
  // The subcommand, not a stray word: `dst raw --json --bogus explain exec` is a `raw` run
  // whose prompt happens to contain `exec`.
  if (argvSubcommand(argv) !== 'exec') return false
  if (argv.includes('--json')) return true
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index] ?? ''
    if (token === '--output-format') {
      const next = (argv[index + 1] ?? '').trim().toLowerCase()
      if (next === 'json' || next === 'ndjson') return true
    } else if (token.startsWith('--output-format=')) {
      const value = token.slice('--output-format='.length).trim().toLowerCase()
      if (value === 'json' || value === 'ndjson') return true
    }
  }
  return false
}

/** Whether parsed exec values select structured stdout (`--json` or `--output-format json|ndjson`). */
function valuesWantExecJsonErrors(values: { json?: boolean; 'output-format'?: string }): boolean {
  if (values.json === true) return true
  const raw = typeof values['output-format'] === 'string' ? values['output-format'].trim().toLowerCase() : ''
  return raw === 'json' || raw === 'ndjson'
}

export async function main(argv: string[] = process.argv.slice(2)): Promise<number> {
  /**
   * The resolved profile's own environment, once `resolveProfile` succeeded: a secret
   * configured there (`config.toml` `[profiles.*.env]`) must be redacted from CLI errors
   * just like one inherited from `process.env` (v0.6.4 M07).
   */
  let profileEnv: Record<string, string> = {}
  /**
   * Redact one CLI error message against the effective child environment (inherited env +
   * the resolved profile's env). Every CLI error path runs its message through this ONCE
   * before writing it to stderr OR the structured stdout JSON, so a value echoed in a
   * rejected flag (`--timeout <secret>`, an unknown command, a bad `--only` profile) never
   * leaks verbatim on either stream.
   */
  const redactCliError = (message: string): string => redactSecrets(message, effectiveSecretValues(profileEnv))
  // `parseArgs` throws on an unknown flag or a missing value: a CLI that answered a typo
  // with an uncaught stack trace is unusable, so report the first line of the problem
  // plus the usage and exit 2.
  let parsed
  try {
    parsed = parseCliArgs(argv)
  } catch (error) {
    const raw = (error instanceof Error ? error.message : String(error)).split('\n')[0] ?? ''
    const first = redactCliError(raw)
    if (argvWantsExecJsonError(argv)) {
      const { writeExecJsonError } = await import('./commands/exec.js')
      writeExecJsonError(first, 2, 'usage', { ...process.env, ...profileEnv })
    }
    console.error(`${first}\n\n${USAGE}`)
    return 2
  }
  const { values, resume, worktree: worktreeFlag, fork: forkFlag, literalPositionals } = parsed
  let positionals = parsed.positionals
  let launchDirectory: { raw: string; resolved: string } | undefined
  const forkRequested = forkFlag !== undefined
  const forkTarget = forkFlag?.target
  if (values.version === true) {
    console.log(VERSION)
    return 0
  }
  if (values.help === true) {
    console.log(USAGE)
    return 0
  }
  const firstPositional = positionals[0]
  let command = firstPositional ?? 'tui'
  if (command === 'help') {
    console.log(USAGE)
    return 0
  }
  if (!SUBCOMMANDS.has(command)) {
    // A bare launch directory (`dst .`, `dsh-tui /path/to/repo`) starts the TUI in that
    // directory. Known subcommands were checked first, so `dst setup` runs the subcommand
    // even when a `setup/` directory exists in cwd; `dst ./setup` launches in it instead.
    // Typos and missing paths still fall through to the unknown-command error below.
    const resolvedDirectory = positionals.length === 1
      ? resolveLaunchDirectory(command, process.env)
      : undefined
    if (resolvedDirectory !== undefined) {
      launchDirectory = { raw: command, resolved: resolvedDirectory }
      command = 'tui'
      positionals = []
    }
  }
  if (command === 'tui' && firstPositional === 'tui') {
    // `dst tui .` (e.g. Orca appends `.` to a configured `dst tui` command): a sole `.`
    // names the working directory instead of sending the one-character prompt "." to the
    // model. After the `--` sentinel (`dst tui -- .`) it stays literal prompt text.
    const tuiWords = positionals.slice(1)
    if (tuiWords.length === 1 && tuiWords[0] === '.' && !literalPositionals.includes('.')) {
      launchDirectory = { raw: '.', resolved: resolve('.') }
      positionals = ['tui']
    }
  }
  if (command !== 'probe' && command !== 'raw' && command !== 'exec' && command !== 'tui'
    && command !== 'setup' && command !== 'update' && command !== 'doctor' && command !== 'completions') {
    console.error(`unknown command "${redactCliError(command)}"\n\n${USAGE}`)
    return 2
  }
  // When `dst exec` asked for a structured stream, every failure — including the argument
  // and input checks below — still writes a `{ type: 'error', ... }` object to stdout, in
  // addition to its stderr message and the deterministic exit code.
  const execJsonErrors = command === 'exec' && valuesWantExecJsonErrors(values)
  /** Report one usage error (stderr + optional exec JSON error on stdout) and answer exit 2. */
  const usageFail = async (message: string): Promise<number> => {
    // Redact ONCE, before either stream sees the text: a rejected flag value is as likely
    // to carry a secret as a runtime failure, and stderr is a stream too (v0.6.4 M07).
    const safe = redactCliError(message)
    console.error(safe)
    if (execJsonErrors) {
      const { writeExecJsonError } = await import('./commands/exec.js')
      writeExecJsonError(safe, 2, 'usage', { ...process.env, ...profileEnv })
    }
    return 2
  }
  const worktreeRef = typeof values['worktree-ref'] === 'string' ? values['worktree-ref'] : worktreeFlag?.ref
  if (worktreeRef !== undefined && worktreeFlag === undefined) {
    return usageFail('--worktree-ref requires -w/--worktree (choose the worktree and its base ref together)')
  }
  if (worktreeFlag !== undefined
    && (command === 'setup' || command === 'update' || command === 'doctor' || command === 'completions')) {
    return usageFail('-w/--worktree is supported only for the interactive UI and profile commands (tui, exec, probe, raw)')
  }
  if (forkRequested && command !== 'tui') {
    return usageFail('--fork is supported only for the interactive UI (dst --fork [id|title])')
  }
  let initialPrompt: string | undefined
  try {
    initialPrompt = resolveInitialPrompt(
      command,
      positionals,
      typeof values['initial-prompt'] === 'string' ? values['initial-prompt'] : undefined,
    )
  } catch (error) {
    return usageFail(error instanceof Error ? error.message : String(error))
  }
  if (values.inline === true && values.fullscreen === true) {
    return usageFail('choose either --inline or --fullscreen')
  }
  if (command === 'completions') {
    if (positionals.length > 2) {
      return usageFail('completions takes one shell: dst completions <bash|zsh|fish>')
    }
    const { runCompletions } = await import('./commands/completions.js')
    try {
      return runCompletions({
        ...(positionals[1] === undefined ? {} : { shell: positionals[1] }),
      })
    } catch (error) {
      return usageFail(`${error instanceof Error ? error.message : String(error)}\nUsage: dst completions <bash|zsh|fish>`)
    }
  }
  if (command === 'setup') {
    // `setup` runs before any profile exists, so it resolves only DSH_HOME — never a
    // launch profile (resolveProfile reads profiles and config that may not exist yet).
    const { runSetup, SETUP_PROFILE_NAMES } = await import('./commands/setup.js')
    const only = values.only
    let profiles: SetupProfileName[] | undefined
    if (only !== undefined) {
      if (!SETUP_PROFILE_NAMES.includes(only as SetupProfileName)) {
        console.error(`unknown --only profile "${redactCliError(only)}" (choose from: ${SETUP_PROFILE_NAMES.join(', ')})`)
        return 2
      }
      profiles = [only as SetupProfileName]
    }
    const dshHome = resolve(expandHome(values['dsh-home'] ?? process.env.DSH_HOME ?? join(envHome(process.env), '.dsh')))
    return runSetup({
      packageRoot: packageRoot(),
      dshHome,
      ...(profiles === undefined ? {} : { profiles }),
      ...(values['flare-url'] === undefined ? {} : { flareUrl: values['flare-url'] }),
      force: values.force === true,
      json: values.json === true,
    })
  }
  if (command === 'update') {
    // `update` upgrades the package itself: like `setup` it runs before any profile exists
    // and needs no launch profile (resolveProfile reads profiles and config that may not exist yet).
    const { runUpdate } = await import('./commands/update.js')
    return runUpdate({
      packageRoot: packageRoot(),
      currentVersion: VERSION,
      ...(values.repo === undefined ? {} : { repo: values.repo }),
      ...(values.ref === undefined ? {} : { ref: values.ref }),
      check: values.check === true,
      force: values.force === true,
      json: values.json === true,
    })
  }
  if (command === 'doctor') {
    // Offline diagnostics: runs before profile resolution and never starts dsh/an overlay.
    const { runDoctor } = await import('./commands/doctor.js')
    return await runDoctor({
      json: values.json === true,
      ...(values['dsh-home'] === undefined ? {} : { dshHome: values['dsh-home'] }),
    })
  }
  if (values.url !== undefined && values.url.trim().length === 0) {
    return usageFail('--url needs a value: dst --url http://host:port')
  }
  // The value is written into the overlay patch and shown by `/diag` and `probe`,
  // so a password embedded in the URL is rejected rather than echoed.
  if (values.url !== undefined && urlHasCredentials(values.url.trim())) {
    return usageFail('--url must not embed credentials (scheme://user:pass@host): pass them through the profile environment instead')
  }
  // Flag validation before anything spawns `dsh`: a mistyped grant, budget or directory is a
  // usage error (exit 2), never a half-launched run in a different sandbox or budget.
  let addDirs: string[] = []
  try {
    addDirs = resolveAddDirs(values['add-dir'] ?? [])
  } catch (error) {
    return usageFail(error instanceof Error ? error.message : String(error))
  }
  let maxTokens: number | undefined
  if (values['max-tokens'] !== undefined) {
    try {
      maxTokens = parseMaxTokens(values['max-tokens'])
    } catch (error) {
      return usageFail(error instanceof Error ? error.message : String(error))
    }
  }
  let cwd: string | undefined
  try {
    cwd = resolveCwdFlag({
      ...(values.cwd === undefined ? {} : { cwd: values.cwd }),
      ...(values.repo === undefined ? {} : { repo: values.repo }),
      ...(launchDirectory === undefined
        ? {}
        : { directory: launchDirectory.resolved, directoryIsDot: launchDirectory.raw === '.' }),
    }, command)
  } catch (error) {
    return usageFail(error instanceof Error ? error.message : String(error))
  }
  let worktree: import('./core/worktree.js').WorktreeInfo | undefined
  if (worktreeFlag !== undefined) {
    const { resolveWorktree, WorktreeError } = await import('./core/worktree.js')
    try {
      const baseCwd = resolve(expandHome(cwd ?? process.cwd(), process.env))
      const selection: import('./core/worktree.js').WorktreeSelection = {
        ...(worktreeFlag.name === undefined ? {} : { name: worktreeFlag.name }),
        ...(worktreeRef === undefined ? {} : { ref: worktreeRef }),
      }
      worktree = await resolveWorktree(baseCwd, selection)
    } catch (error) {
      if (error instanceof WorktreeError) return usageFail(error.message)
      return usageFail(`worktree failed: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  const effectiveCwd = worktree === undefined ? cwd : worktree.path
  let profile
  try {
    profile = resolveProfile({
      ...(values.profile === undefined ? {} : { profile: values.profile }),
      ...(values.provider === undefined ? {} : { provider: values.provider }),
      ...(values.model === undefined ? {} : { model: values.model }),
      ...(values.effort === undefined ? {} : { effort: values.effort }),
      ...(effectiveCwd === undefined ? {} : { cwd: effectiveCwd }),
      ...(values['dsh-home'] === undefined ? {} : { dshHome: values['dsh-home'] }),
    })
  } catch (error) {
    return usageFail(error instanceof Error ? error.message : String(error))
  }
  // A secret configured in the profile's own environment (`config.toml` `[profiles.*.env]`)
  // must be redacted from every later CLI error, not just an inherited one (v0.6.4 M07).
  profileEnv = profile.env
  const { mode, ...bridge } = resolveConnectionMode(values.stock === true)
  const configOverrides = configOverridesFromFlags(values)
  const overrides = {
    ...(configOverrides === undefined ? {} : { configOverrides }),
    ...(addDirs.length === 0 ? {} : { additionalWritableRoots: addDirs }),
    ...(maxTokens === undefined ? {} : { maxTokens }),
  }

  if (command === 'probe') {
    const { runProbe } = await import('./commands/probe.js')
    return runProbe({
      profile,
      mode,
      ...(bridge.bridgePath === undefined ? {} : { bridgePath: bridge.bridgePath }),
      ...overrides,
      json: values.json === true,
      showOverlay: values.overlay === true,
    })
  }
  if (command === 'raw') {
    const prompt = positionals.slice(1).join(' ').trim()
    if (prompt.length === 0) {
      console.error('raw needs a prompt: dst raw [options] <prompt...>')
      return 2
    }
    const { runRaw } = await import('./commands/raw.js')
    return runRaw({
      profile,
      mode,
      ...(bridge.bridgePath === undefined ? {} : { bridgePath: bridge.bridgePath }),
      prompt,
      ...overrides,
      json: values.json === true,
      yes: values.yes === true,
      allowTruncated: values['allow-truncated'] === true,
    })
  }
  if (command === 'exec') {
    // Every input problem is a usage error raised BEFORE `dsh` spawns: a conflicting or
    // unknown `--output-format`, a prompt that cannot be resolved, an unreadable/oversized/
    // non-image `--image`, a bad `--timeout`.
    const {
      ExecUsageError, assertExecAnswerFormatExclusive, assertExecOutputSchemaStdinFree, assertExecToolFilter,
      loadExecAnswerFormat, loadExecImages, parseExecIncludeDeltas, parseExecMaxTurns, parseExecOutputFormat,
      parseExecPermission, parseExecTimeout, parseExecToolList, readStdinText, resolveExecPrompt, runExec,
    } = await import('./commands/exec.js')
    let outputFormat: ExecOutputFormat
    let includeDeltas = false
    try {
      outputFormat = parseExecOutputFormat(
        typeof values['output-format'] === 'string' ? values['output-format'] : undefined,
        values.json === true,
      )
      includeDeltas = parseExecIncludeDeltas(outputFormat, values['include-deltas'] === true)
    } catch (error) {
      if (!(error instanceof ExecUsageError)) throw error
      return usageFail(error.message)
    }
    if (resume.resumePicker && resume.resumeId === undefined) {
      return usageFail('exec --resume needs a session id: dst exec --resume <id> [prompt...]')
    }
    if (values.continue === true && resume.resumeId !== undefined) {
      return usageFail('choose either -c/--continue or --resume <id>')
    }
    let prompt: string
    let images: ExecImageBlock[]
    let timeoutMs: number | undefined
    let permission: string | undefined
    let answerFormat: ExecAnswerFormat | undefined
    let maxTurns: number | undefined
    let toolFilter: { tools?: string[]; disallowedTools?: string[] } = {}
    const words = positionals.slice(1)
    const promptFile = typeof values['prompt-file'] === 'string' ? values['prompt-file'] : undefined
    const stdinTty = process.stdin.isTTY === true
    const formatFlags: ExecAnswerFormatFlags = {
      ...(typeof values['output-schema'] === 'string' ? { outputSchema: values['output-schema'] } : {}),
      ...(typeof values['output-lark'] === 'string' ? { outputLark: values['output-lark'] } : {}),
      ...(values['output-json'] === true ? { outputJson: true } : {}),
    }
    try {
      // The structured-output flags are checked before the prompt reads stdin: a conflicting
      // flag or `--output-schema -` beside a stdin prompt must fail without draining the pipe.
      assertExecAnswerFormatExclusive(formatFlags)
      assertExecOutputSchemaStdinFree(formatFlags, {
        words,
        ...(promptFile === undefined ? {} : { promptFile }),
        stdinTty,
      })
      if (values['max-turns'] !== undefined) maxTurns = parseExecMaxTurns(values['max-turns'])
      const parsedTools = parseExecToolList(values.tools, '--tools')
      const parsedDisallowed = parseExecToolList(values['disallowed-tools'], '--disallowed-tools')
      assertExecToolFilter(parsedTools, parsedDisallowed)
      toolFilter = {
        ...(parsedTools === undefined ? {} : { tools: parsedTools }),
        ...(parsedDisallowed === undefined ? {} : { disallowedTools: parsedDisallowed }),
      }
      prompt = await resolveExecPrompt({
        words,
        ...(promptFile === undefined ? {} : { promptFile }),
        stdinTty,
        readStdin: () => readStdinText(),
      })
      images = loadExecImages(values.image ?? [])
      if (values.timeout !== undefined) timeoutMs = parseExecTimeout(values.timeout)
      if (values.permission !== undefined) permission = parseExecPermission(values.permission)
      answerFormat = await loadExecAnswerFormat({ flags: formatFlags })
    } catch (error) {
      if (!(error instanceof ExecUsageError)) throw error
      return usageFail(error.message)
    }
    return runExec({
      profile,
      mode,
      ...(bridge.bridgePath === undefined ? {} : { bridgePath: bridge.bridgePath }),
      ...overrides,
      prompt,
      outputFormat,
      ...(answerFormat === undefined ? {} : { answerFormat }),
      ...(includeDeltas ? { includeDeltas: true } : {}),
      ...(images.length === 0 ? {} : { images }),
      ...(resume.resumeId === undefined ? {} : { resumeId: resume.resumeId }),
      ...(values.continue === true ? { continueLatest: true } : {}),
      // `--cwd` / `--repo` (or a resolved worktree) was passed: a resumed session must be
      // verified (or moved) to it.
      ...(effectiveCwd === undefined ? {} : { explicitCwd: true }),
      ...(permission === undefined ? {} : { permission }),
      yes: values.yes === true,
      ...(values['allow-denied'] === true ? { allowDenied: true } : {}),
      ...(values['allow-truncated'] === true ? { allowTruncated: true } : {}),
      ...(values.verbose === true ? { verbose: true } : {}),
      ...(values['show-thinking'] === true ? { showThinking: true } : {}),
      ...(values['print-session-id'] === true ? { printSessionId: true } : {}),
      ...(timeoutMs === undefined ? {} : { timeoutMs }),
      ...(maxTurns === undefined ? {} : { maxTurns }),
      ...(toolFilter.tools === undefined ? {} : { tools: toolFilter.tools }),
      ...(toolFilter.disallowedTools === undefined ? {} : { disallowedTools: toolFilter.disallowedTools }),
      ...(worktree === undefined ? {} : { worktree }),
    })
  }
  if (values['continue'] === true && (resume.resumeId !== undefined || resume.resumePicker)) {
    console.error('choose either -c/--continue or --resume [id]')
    return 2
  }
  if (resume.resumePicker && initialPrompt !== undefined) {
    return usageFail('-i/--initial-prompt cannot be combined with bare --resume; pass --resume <id-or-title> -i <prompt>')
  }
  if (forkRequested) {
    if (forkTarget !== undefined && values['continue'] === true) {
      console.error('choose either -c/--continue or --fork <id-or-title>')
      return 2
    }
    if (forkTarget !== undefined && resume.resumeId !== undefined && forkTarget !== resume.resumeId) {
      return usageFail('--fork <id-or-title> conflicts with --resume <other>: pass one session or name the same one')
    }
    if (resume.resumePicker) {
      return usageFail('--fork cannot be combined with bare --resume; pass --fork <id-or-title> or --resume <id-or-title> --fork')
    }
  }
  // The interactive UI needs a TTY: checked BEFORE anything is spawned or the TUI graph is
  // imported, so `echo hi | dst` still exits 2 without loading react/ink or starting `dsh`
  // (v0.6.2 Pass 2 P2).
  if (process.stdin.isTTY !== true || process.stdout.isTTY !== true) {
    console.error('the interactive UI needs a TTY (try `dst raw <prompt>`)')
    return 2
  }
  // React and Ink pick their production or development build from `NODE_ENV` the moment
  // they are first imported (React's entry point branches on it to pick `react.production.js`
  // or `react.development.js`, and the reconciler follows). A static `import { runTui } from
  // './tui.js'` at the top of this file hoists above every line of top-level code in the
  // module graph, so an assignment written here could never run first — the shipped `dst`
  // loaded the development builds whenever the user's environment left `NODE_ENV` unset.
  // Importing the TUI module dynamically on this one entry path puts the assignment ahead
  // of react/ink: an explicit NODE_ENV the user set still wins, and the non-TUI commands
  // (`--version`, `probe`, `raw`, `setup`, `update`) never load react or ink at all.
  process.env.NODE_ENV ??= 'production'
  // Parallel startup (v0.6.2 Pass 2 P2): start the connection BEFORE `import('./tui.js')`,
  // so the dsh boot (`dsh --dump-config` + spawn + `initialize`) overlaps the ~120 ms module
  // graph load and the OSC 11 theme probe instead of following them serially.
  //
  // Signals during this window (v0.6.2 startup audit H1): a listener that only restored raw
  // mode swallowed the signal (attaching any listener replaces the default termination), so
  // the boot handler below aborts the in-flight `connect()`, restores raw mode and exits with
  // the POSIX signal code (`128 + signum`: 130/143/129). `runTui` calls `onSignalHandoff`
  // once its own handlers are installed, so every signal is handled exactly once.
  const connectAbort = new AbortController()
  const restoreRawMode = (): void => {
    try {
      const stdin = process.stdin as { isRaw?: boolean; setRawMode?: (mode: boolean) => void }
      if (stdin.isRaw === true) stdin.setRawMode?.(false)
    } catch { /* the terminal is already gone */ }
  }
  const signalExitCode = (signal: NodeJS.Signals): number =>
    signal === 'SIGINT' ? 130 : signal === 'SIGHUP' ? 129 : 143
  let pendingConnection: Promise<import('./dsh/connection.js').Connection> | undefined
  let bootSignalOwner = true
  const onBootSignal = (signal: NodeJS.Signals): void => {
    if (!bootSignalOwner) return
    bootSignalOwner = false
    detachBootSignals()
    const code = signalExitCode(signal)
    restoreRawMode()
    // Kills any spawned `dsh --dump-config` / `dsh` child and removes its overlay at once,
    // so the exit below never waits for the boot (or its 60 s timeout).
    connectAbort.abort()
    const finish = (): void => { process.exit(code) }
    const connection = pendingConnection
    if (connection === undefined) {
      finish()
      return
    }
    // A connection that already resolved before the signal closes cleanly first; the bounded
    // timer guarantees exit even if a cleanup step stalls.
    const timer = setTimeout(finish, 500)
    void connection.then(c => c.close().catch(() => {}), () => {})
      .finally(() => { clearTimeout(timer); finish() })
  }
  const onBootSigint = (): void => { onBootSignal('SIGINT') }
  const onBootSigterm = (): void => { onBootSignal('SIGTERM') }
  const onBootSighup = (): void => { onBootSignal('SIGHUP') }
  const detachBootSignals = (): void => {
    process.off('SIGINT', onBootSigint)
    process.off('SIGTERM', onBootSigterm)
    process.off('SIGHUP', onBootSighup)
  }
  process.on('SIGINT', onBootSigint)
  process.on('SIGTERM', onBootSigterm)
  process.on('SIGHUP', onBootSighup)
  const handOffBootSignals = (): void => {
    bootSignalOwner = false
    detachBootSignals()
  }
  try {
    const { connect } = await import('./dsh/connection.js')
    const { tuiClientContext } = await import('./dsh/client-context.js')
    pendingConnection = connect({
      profile,
      mode,
      ...(bridge.bridgePath === undefined ? {} : { bridgePath: bridge.bridgePath }),
      ...overrides,
      uiControl: true,
      clientContext: tuiClientContext(profile.name),
      signal: connectAbort.signal,
    })
    // `runTui` observes this promise; catching here keeps an aborted boot from surfacing an
    // unhandled rejection if the TUI module never gets to attach it.
    void pendingConnection.catch(() => {})
    const { runTui } = await import('./tui.js')
    return await runTui({
      profile,
      mode,
      fullscreen: values.inline !== true,
      pendingConnection,
      abortConnect: () => { connectAbort.abort() },
      onSignalHandoff: handOffBootSignals,
      ...(bridge.bridgePath === undefined ? {} : { bridgePath: bridge.bridgePath }),
      ...overrides,
      ...(values['continue'] === true ? { continueSession: true } : {}),
      ...(resume.resumeId === undefined ? {} : { resumeSessionId: resume.resumeId }),
      ...(resume.resumePicker ? { resumePicker: true } : {}),
      ...(forkFlag === undefined ? {} : { fork: forkFlag }),
      ...(worktree === undefined ? {} : { worktree }),
      ...(initialPrompt === undefined ? {} : { initialPrompt }),
    })
  } catch (error) {
    // `import('./tui.js')` (or anything before `runTui` took ownership) failed: abort and
    // close the connection that was already starting so no dsh child or overlay temp dir
    // leaks.
    connectAbort.abort()
    if (pendingConnection !== undefined) {
      void pendingConnection.then(connection => connection.close().catch(() => {}), () => {})
    }
    throw error
  } finally {
    // Never leave the pre-runTui handlers installed: `runTui` detaches them at handoff, and
    // a failed import or early return still cleans them up here.
    detachBootSignals()
  }
}

if (process.argv[1] !== undefined && fileURLToPath(import.meta.url) === (await import('node:fs')).realpathSync(process.argv[1])) {
  const code = await main()
  process.exitCode = code
}
