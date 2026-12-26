#!/usr/bin/env node
import { existsSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { envHome, expandHome, resolveTarget } from './config.js'
import { VERSION } from './version.js'
import { runProbe } from './commands/probe.js'
import { runRaw } from './commands/raw.js'
import { runSetup, SETUP_PROFILE_NAMES } from './commands/setup.js'
import type { SetupProfileName } from './commands/setup.js'
import { runUpdate } from './commands/update.js'
import { urlHasCredentials } from './core/redact.js'
import type { ConnectionMode } from './dsh/connection.js'
import type { ConfigOverrides } from './types.js'

const USAGE = `dst — a small, terminal-native TUI for the DeepSeek Harness

Usage:
  dst [tui] [options]                 interactive UI
  dst probe [options]                 connect, report route/capabilities/diagnostics, exit
  dst raw [options] <prompt...>       send one prompt and print raw notifications
  dst setup [options]                 install the dsh-tui and flare profiles into DSH_HOME
  dst update [options]                upgrade dsh-tui to the latest release

Options:
  -p, --profile <name>  configured target or dsh profile (default: dsh-tui; built-in: dsh-tui, flare)
  --provider <name>     override provider route
  --model <name>        override model
  --effort <name>       override reasoning effort
  --cwd <dir>           workspace directory (default: current directory)
  --dsh-home <dir>      DSH_HOME for the child (default: $DSH_HOME or ~/.dsh)
  --stock               use the stock sdk-jsonrpc-server instead of the dsh-tui bridge
  --json                machine-readable output
  --yes                 answer approval requests with allowed-once in raw mode
  --allow-truncated     raw: exit 0 when the answer was truncated (length/max-tokens)
  --overlay             print the generated overlay
  --inline              use the inline scrollback UI instead of the fullscreen TUI
  -c, --continue        continue the most recent session in this directory
  --resume [id]         resume a session by id; with no id, open the resume picker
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
  --rollback <rev>      move a linked checkout back to a commit through the collision preflight
  --repo <url>          repository to update from (no user:pass@ on http(s); default: package.json repository)
  --force               reinstall even when already on the latest version
  --json                print the result as JSON

Flare profile options:
  --allow-unsafe        auto-approve flagged flare actions (flare-agent.allowUnsafe)
  --no-agents-md        skip repository AGENTS.md in the flare prompt (flare-agent.loadAgentsMd)
  --url <url>           flare server endpoint (llm-flare.baseURL; no user:pass@)

Config overrides are written into the temporary overlay patch, which is applied last,
and only for profile rows the target profile actually mounts (the rest are reported as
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
 * pass on any target: on a profile without `flare-agent`/`llm-flare` they are reported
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

/** The CLI subcommands: a token naming one is never taken as a `--resume` session id. */
const SUBCOMMANDS = new Set(['tui', 'probe', 'raw', 'setup', 'update'])

/** Flags that consume the token after them, so their value is never a positional word. */
const VALUE_FLAGS = new Set([
  '-p', '--profile', '--provider', '--model', '--effort', '--cwd', '--dsh-home',
  '--url', '--flare-url', '--only', '--ref', '--repo', '--rollback',
])

/**
 * Boolean flags that stay flags even after a `raw` prompt has begun: `dst raw "fix it"
 * --yes` is a scripted invocation, not a prompt that mentions `--yes`.
 */
const BOOLEAN_FLAGS = new Set([
  '--stock', '--json', '--yes', '--overlay', '--help', '-V', '--version', '--inline',
  '-c', '--continue', '--allow-unsafe', '--no-agents-md', '--force', '--check',
  '--allow-truncated',
])

/** The option table `parseArgs` parses. */
const CLI_OPTIONS = {
  profile: { type: 'string', short: 'p' },
  provider: { type: 'string' },
  model: { type: 'string' },
  effort: { type: 'string' },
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
  continue: { type: 'boolean', short: 'c', default: false },
  'allow-unsafe': { type: 'boolean', default: false },
  'no-agents-md': { type: 'boolean', default: false },
  url: { type: 'string' },
  'flare-url': { type: 'string' },
  only: { type: 'string' },
  force: { type: 'boolean', default: false },
  check: { type: 'boolean', default: false },
  ref: { type: 'string' },
  repo: { type: 'string' },
  rollback: { type: 'string' },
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
 * Where a `raw` prompt begins in the extracted `args`: the first non-flag word after the
 * `raw` subcommand and its options (`args.length` when the command is not `raw` or no
 * prompt word has appeared). Everything from there on is prompt text — a flag-shaped word
 * in the prompt (`raw explain the --resume flag`) has to reach the prompt, not the option
 * parser.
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
      if (command !== 'raw') return args.length
      continue
    }
    return index
  }
  return args.length
}

/**
 * `--resume` without an id opens the picker; `--resume <id>` or `--resume=<id>` resumes
 * directly. A `--resume` value that names a subcommand is not a session id (`--resume raw
 * hi` asks for the picker and leaves `raw hi` alone). Everything from `--` onward — and
 * everything after a `raw` prompt begins (`raw explain the --resume flag`) — is passed
 * through verbatim: past those points the words belong to the prompt rather than to our
 * flags.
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
    // The `raw` prompt has begun: every remaining token is prompt text, even one that looks
    // like one of our flags.
    if (subcommand === 'raw' && !arg.startsWith('-')) {
      args.push(...argv.slice(index))
      break
    }
    if (arg === '--resume') {
      const next = argv[index + 1]
      if (next !== undefined && !next.startsWith('-') && !SUBCOMMANDS.has(next)) {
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
 * Parse CLI argv: the option values, the ordered positionals (the `raw` prompt words
 * included) and the `--resume` extraction. `parseArgs` may throw — {@link main} turns that
 * into the usage message and exit 2.
 */
export function parseCliArgs(argv: string[]) {
  const resume = extractResume(argv)
  // A `raw` prompt may itself contain a flag-shaped word (`raw explain the --resume flag`):
  // those tokens are prompt text. Only the part before the prompt is option-parsed, and the
  // prompt region is split so a known flag after it still parses (`raw "fix it" --yes`) while
  // everything else stays literal prompt text, in order.
  const promptStart = rawPromptStart(resume.args)
  const { options, prompt } = partitionRawTail(resume.args.slice(promptStart))
  const parsed = parseArgs({
    args: [...resume.args.slice(0, promptStart), ...options],
    allowPositionals: true,
    options: CLI_OPTIONS,
  })
  return { values: parsed.values, positionals: [...parsed.positionals, ...prompt], resume }
}

export async function main(argv: string[] = process.argv.slice(2)): Promise<number> {
  // `parseArgs` throws on an unknown flag or a missing value: a CLI that answered a typo
  // with an uncaught stack trace is unusable, so report the first line of the problem
  // plus the usage and exit 2.
  let parsed
  try {
    parsed = parseCliArgs(argv)
  } catch (error) {
    const first = (error instanceof Error ? error.message : String(error)).split('\n')[0] ?? ''
    console.error(`${first}\n\n${USAGE}`)
    return 2
  }
  const { values, positionals, resume } = parsed
  if (values.version === true) {
    console.log(VERSION)
    return 0
  }
  if (values.help === true) {
    console.log(USAGE)
    return 0
  }
  const command = positionals[0] ?? 'tui'
  if (command === 'help') {
    console.log(USAGE)
    return 0
  }
  if (command !== 'probe' && command !== 'raw' && command !== 'tui' && command !== 'setup' && command !== 'update') {
    console.error(`unknown command "${command}"\n\n${USAGE}`)
    return 2
  }
  if (command === 'setup') {
    // `setup` runs before any profile exists, so it resolves only DSH_HOME — never a
    // target (resolveTarget reads profiles and config that may not exist yet).
    const only = values.only
    let profiles: SetupProfileName[] | undefined
    if (only !== undefined) {
      if (!SETUP_PROFILE_NAMES.includes(only as SetupProfileName)) {
        console.error(`unknown --only profile "${only}" (choose from: ${SETUP_PROFILE_NAMES.join(', ')})`)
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
    // and needs no target (resolveTarget reads profiles and config that may not exist yet).
    return runUpdate({
      packageRoot: packageRoot(),
      currentVersion: VERSION,
      ...(values.repo === undefined ? {} : { repo: values.repo }),
      ...(values.ref === undefined ? {} : { ref: values.ref }),
      ...(values.rollback === undefined ? {} : { rollback: values.rollback }),
      check: values.check === true,
      force: values.force === true,
      json: values.json === true,
    })
  }
  if (values.url !== undefined && values.url.trim().length === 0) {
    console.error('--url needs a value: dst --url http://host:port')
    return 2
  }
  // The value is written into the overlay patch and shown by `/diag` and `probe`,
  // so a password embedded in the URL is rejected rather than echoed.
  if (values.url !== undefined && urlHasCredentials(values.url.trim())) {
    console.error('--url must not embed credentials (scheme://user:pass@host): pass them through the target environment instead')
    return 2
  }
  let target
  try {
    target = resolveTarget({
      ...(values.profile === undefined ? {} : { profile: values.profile }),
      ...(values.provider === undefined ? {} : { provider: values.provider }),
      ...(values.model === undefined ? {} : { model: values.model }),
      ...(values.effort === undefined ? {} : { effort: values.effort }),
      ...(values.cwd === undefined ? {} : { cwd: values.cwd }),
      ...(values['dsh-home'] === undefined ? {} : { dshHome: values['dsh-home'] }),
    })
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    return 2
  }
  const { mode, ...bridge } = resolveConnectionMode(values.stock === true)
  const configOverrides = configOverridesFromFlags(values)
  const overrides = configOverrides === undefined ? {} : { configOverrides }

  if (command === 'probe') {
    return runProbe({
      target,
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
    return runRaw({
      target,
      mode,
      ...(bridge.bridgePath === undefined ? {} : { bridgePath: bridge.bridgePath }),
      prompt,
      ...overrides,
      json: values.json === true,
      yes: values.yes === true,
      allowTruncated: values['allow-truncated'] === true,
    })
  }
  if (values['continue'] === true && (resume.resumeId !== undefined || resume.resumePicker)) {
    console.error('choose either -c/--continue or --resume [id]')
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
  const { runTui } = await import('./tui.js')
  return runTui({
    target,
    mode,
    fullscreen: values.inline !== true,
    ...(bridge.bridgePath === undefined ? {} : { bridgePath: bridge.bridgePath }),
    ...overrides,
    ...(values['continue'] === true ? { continueSession: true } : {}),
    ...(resume.resumeId === undefined ? {} : { resumeSessionId: resume.resumeId }),
    ...(resume.resumePicker ? { resumePicker: true } : {}),
  })
}

if (process.argv[1] !== undefined && fileURLToPath(import.meta.url) === (await import('node:fs')).realpathSync(process.argv[1])) {
  const code = await main()
  process.exitCode = code
}
