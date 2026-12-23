#!/usr/bin/env node
import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { resolveTarget } from './config.js'
import { VERSION } from './version.js'
import { runProbe } from './commands/probe.js'
import { runRaw } from './commands/raw.js'
import { runTui } from './tui.js'
import type { ConnectionMode } from './dsh/connection.js'

const USAGE = `dsh-tui — a small, freehand-shaped TUI for the DeepSeek Harness

Usage:
  dsh-tui [tui] [options]             interactive UI
  dsh-tui probe [options]             connect, report route/capabilities/diagnostics, exit
  dsh-tui raw [options] <prompt...>   send one prompt and print raw notifications

Options:
  --target <name>     configured target (default: dsh-tui; built-in: dsh-tui, flare, freehand)
  --profile <name>    use this dsh profile directly (ad-hoc target)
  --provider <name>   override provider route
  --model <name>      override model
  --effort <name>     override reasoning effort
  --cwd <dir>         workspace directory (default: current directory)
  --dsh-home <dir>    DSH_HOME for the child (default: $DSH_HOME or ~/.dsh)
  --stock             use the stock sdk-jsonrpc-server instead of the dsh-tui bridge
  --json              machine-readable output
  --yes               answer approval requests with allowed-once in raw mode
  --overlay           print the generated overlay
  --inline            use the inline scrollback UI instead of the fullscreen TUI
  -c, --continue      continue the most recent session in this directory
  --resume [id]       resume a session by id; with no id, open the resume picker
  -V, --version       print the version
  --help              show this help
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

function resolveConnectionMode(stock: boolean): { mode: ConnectionMode; bridgePath?: string; progressPath?: string } {
  const progressPath = join(packageRoot(), 'dist', 'dsh-tui-progress.mjs')
  const progress = existsSync(progressPath) ? progressPath : undefined
  if (stock) return { mode: 'stock', ...(progress === undefined ? {} : { progressPath: progress }) }
  const bridgePath = join(packageRoot(), 'dist', 'dsh-tui-bridge.mjs')
  if (existsSync(bridgePath)) return { mode: 'bridge', bridgePath, ...(progress === undefined ? {} : { progressPath: progress }) }
  return { mode: 'stock', ...(progress === undefined ? {} : { progressPath: progress }) }
}

/** `--resume` without an id opens the picker; `--resume <id>` or `--resume=<id>` resumes directly. */
export function extractResume(argv: string[]): { args: string[]; resumeId?: string; resumePicker: boolean } {
  const args: string[] = []
  let resumeId: string | undefined
  let resumePicker = false
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index] ?? ''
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
  const { values, positionals } = parseArgs({
    args: resume.args,
    allowPositionals: true,
    options: {
      target: { type: 'string' },
      profile: { type: 'string' },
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
    },
  })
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
  if (command !== 'probe' && command !== 'raw' && command !== 'tui') {
    console.error(`unknown command "${command}"\n\n${USAGE}`)
    return 2
  }
  let target
  try {
    target = resolveTarget({
      ...(values.target === undefined ? {} : { target: values.target }),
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

  if (command === 'probe') {
    return runProbe({
      target,
      mode,
      ...(bridge.bridgePath === undefined ? {} : { bridgePath: bridge.bridgePath }),
      ...(bridge.progressPath === undefined ? {} : { progressPath: bridge.progressPath }),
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
      ...(bridge.progressPath === undefined ? {} : { progressPath: bridge.progressPath }),
      prompt,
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
    ...(bridge.progressPath === undefined ? {} : { progressPath: bridge.progressPath }),
    ...(values['continue'] === true ? { continueSession: true } : {}),
    ...(resume.resumeId === undefined ? {} : { resumeSessionId: resume.resumeId }),
    ...(resume.resumePicker ? { resumePicker: true } : {}),
  })
}

if (process.argv[1] !== undefined && fileURLToPath(import.meta.url) === (await import('node:fs')).realpathSync(process.argv[1])) {
  const code = await main()
  process.exitCode = code
}
