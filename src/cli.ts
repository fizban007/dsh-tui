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
import { runTui } from './tui.js'
import { urlHasCredentials } from './core/redact.js'
import type { ConnectionMode } from './dsh/connection.js'
import type { ConfigOverrides } from './types.js'

const USAGE = `dsh-tui — a small, freehand-shaped TUI for the DeepSeek Harness

Usage:
  dsh-tui [tui] [options]             interactive UI
  dsh-tui probe [options]             connect, report route/capabilities/diagnostics, exit
  dsh-tui raw [options] <prompt...>   send one prompt and print raw notifications
  dsh-tui setup [options]             install the dsh-tui and flare profiles into DSH_HOME

Options:
  -p, --profile <name>  configured target or dsh profile (default: dsh-tui; built-in: dsh-tui, flare, freehand)
  --provider <name>     override provider route
  --model <name>        override model
  --effort <name>       override reasoning effort
  --cwd <dir>           workspace directory (default: current directory)
  --dsh-home <dir>      DSH_HOME for the child (default: $DSH_HOME or ~/.dsh)
  --stock               use the stock sdk-jsonrpc-server instead of the dsh-tui bridge
  --json                machine-readable output
  --yes                 answer approval requests with allowed-once in raw mode
  --overlay             print the generated overlay
  --inline              use the inline scrollback UI instead of the fullscreen TUI
  -c, --continue        continue the most recent session in this directory
  --resume [id]         resume a session by id; with no id, open the resume picker
  -V, --version         print the version
  --help                show this help

Setup options (dsh-tui setup):
  --flare-url <url>     flare server endpoint written into the generated flare profile (no user:pass@)
  --only <name>         install only one profile: dsh-tui or flare
  --force               replace a profile that already exists
  --dsh-home <dir>      DSH_HOME to install into (default: $DSH_HOME or ~/.dsh)
  --json                print the install summary as JSON

Flare profile options:
  --allow-unsafe        auto-approve flagged flare actions (flare-agent.allowUnsafe)
  --no-agents-md        skip repository AGENTS.md in the flare prompt (flare-agent.loadAgentsMd)
  --progress-updates    keep flare-agent's "Progress updates" prompt block (the flare profile turns it off)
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
  'progress-updates'?: boolean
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
  if (values['progress-updates'] === true) flareAgent.progressUpdates = true
  if (Object.keys(flareAgent).length > 0) overrides['flare-agent'] = flareAgent
  const url = typeof values.url === 'string' ? values.url.trim() : ''
  if (url.length > 0) overrides['llm-flare'] = { baseURL: url }
  return Object.keys(overrides).length === 0 ? undefined : overrides
}

/**
 * `--resume` without an id opens the picker; `--resume <id>` or `--resume=<id>` resumes
 * directly. Everything from `--` onward is passed through verbatim: past that sentinel the
 * words belong to the prompt (`raw -- what does --resume do` asks about the flag rather
 * than resuming a session).
 */
export function extractResume(argv: string[]): { args: string[]; resumeId?: string; resumePicker: boolean } {
  const args: string[] = []
  let resumeId: string | undefined
  let resumePicker = false
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index] ?? ''
    if (arg === '--') {
      args.push(...argv.slice(index))
      break
    }
    if (arg === '--resume') {
      const next = argv[index + 1]
      if (next !== undefined && !next.startsWith('-')) {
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
  }
  return { args, ...(resumeId === undefined ? {} : { resumeId }), resumePicker }
}

export async function main(argv: string[] = process.argv.slice(2)): Promise<number> {
  const resume = extractResume(argv)
  // `parseArgs` throws on an unknown flag or a missing value: a CLI that answered a typo
  // with an uncaught stack trace is unusable, so report the first line of the problem
  // plus the usage and exit 2.
  let parsed
  try {
    parsed = parseArgs({
      args: resume.args,
      allowPositionals: true,
      options: {
        profile: { type: 'string', short: 'p' },
        provider: { type: 'string' },
        model: { type: 'string' },
        effort: { type: 'string' },
        cwd: { type: 'string' },
        'dsh-home': { type: 'string' },
        stock: { type: 'boolean', default: false },
        json: { type: 'boolean', default: false },
        yes: { type: 'boolean', default: false },
        overlay: { type: 'boolean', default: false },
        help: { type: 'boolean', default: false },
        version: { type: 'boolean', short: 'V', default: false },
        inline: { type: 'boolean', default: false },
        continue: { type: 'boolean', short: 'c', default: false },
        'allow-unsafe': { type: 'boolean', default: false },
        'no-agents-md': { type: 'boolean', default: false },
        'progress-updates': { type: 'boolean', default: false },
        url: { type: 'string' },
        'flare-url': { type: 'string' },
        only: { type: 'string' },
        force: { type: 'boolean', default: false },
      },
    })
  } catch (error) {
    const first = (error instanceof Error ? error.message : String(error)).split('\n')[0] ?? ''
    console.error(`${first}\n\n${USAGE}`)
    return 2
  }
  const { values, positionals } = parsed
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
  if (command !== 'probe' && command !== 'raw' && command !== 'tui' && command !== 'setup') {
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
  if (values.url !== undefined && values.url.trim().length === 0) {
    console.error('--url needs a value: dsh-tui --url http://host:port')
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
      console.error('raw needs a prompt: dsh-tui raw [options] <prompt...>')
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
    })
  }
  if (values['continue'] === true && (resume.resumeId !== undefined || resume.resumePicker)) {
    console.error('choose either -c/--continue or --resume [id]')
    return 2
  }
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
