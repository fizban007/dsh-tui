import { spawn } from 'node:child_process'
import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import { once } from 'node:events'
import { rmSync } from 'node:fs'
import { JsonRpcClient } from '../protocol/client.js'
import { writeOverlay } from '../launch/overlay.js'
import { defaultRouteFromDump, readProfileDump } from './profile.js'
import { dshBin, dshProcessEnv } from './spawn.js'
import type { ModelRoute, ResolvedTarget, ServerInfo } from '../types.js'

export type ConnectionMode = 'bridge' | 'stock'

export interface ConnectOptions {
  target: ResolvedTarget
  /** Defaults to 'bridge' when a bridge path is supplied, otherwise 'stock'. */
  mode?: ConnectionMode
  bridgePath?: string
}

export interface Connection {
  target: ResolvedTarget
  mode: ConnectionMode
  route: ModelRoute
  child: ChildProcessWithoutNullStreams
  client: JsonRpcClient
  serverInfo: ServerInfo
  capabilities: unknown
  overlayPath: string
  overlayText: string
  stderrLines: string[]
  diagnostics(): string[]
  close(): Promise<void>
}

const DIAGNOSTIC_PATTERN = /pending|failed to import|did not activate|error|warn/i

function delay(ms: number): Promise<void> {
  return new Promise(resolve => { setTimeout(resolve, ms) })
}

function waitForExit(child: ChildProcessWithoutNullStreams, ms: number): Promise<boolean> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve(true)
  return new Promise(resolve => {
    const timer = setTimeout(() => { cleanup(); resolve(false) }, ms)
    const onExit = (): void => { cleanup(); resolve(true) }
    const cleanup = (): void => { clearTimeout(timer); child.off('exit', onExit) }
    child.once('exit', onExit)
  })
}

async function stopChild(child: ChildProcessWithoutNullStreams): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return
  child.kill('SIGTERM')
  await Promise.race([once(child, 'exit'), delay(2000)])
  if (child.exitCode === null && child.signalCode === null) {
    child.kill('SIGKILL')
    await Promise.race([once(child, 'exit'), delay(1000)])
  }
}

export async function connect(options: ConnectOptions): Promise<Connection> {
  const { target } = options
  const dump = readProfileDump(target)
  const rows = dump.rows
  const fallback = defaultRouteFromDump(rows)
  const provider = target.provider ?? fallback?.provider
  const model = target.model ?? fallback?.model
  if (provider === undefined || model === undefined) {
    throw new Error(`target "${target.name}" (profile ${target.profile}) has no provider/model; set them in config or pass --provider/--model`)
  }
  const reasoningEffort = target.effort ?? fallback?.reasoningEffort
  const route: ModelRoute = { provider, model, ...(reasoningEffort === undefined ? {} : { reasoningEffort }) }

  const mode: ConnectionMode = options.mode ?? (options.bridgePath === undefined ? 'stock' : 'bridge')
  const overlay = writeOverlay(target, rows, mode === 'bridge' ? { mode, ...(options.bridgePath === undefined ? {} : { bridgePath: options.bridgePath }) } : { mode })

  const args = ['--profile', target.profile, '--patch', overlay.path]
  for (const patch of target.patches) args.push('--patch', patch)
  const child = spawn(dshBin(), args, {
    cwd: target.cwd,
    env: dshProcessEnv(target),
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  const stderrLines: string[] = []
  let stderrPartial = ''
  child.stderr.setEncoding('utf8')
  child.stderr.on('data', (chunk: string) => {
    stderrPartial += chunk
    for (;;) {
      const index = stderrPartial.indexOf('\n')
      if (index < 0) break
      const line = stderrPartial.slice(0, index).trimEnd()
      stderrPartial = stderrPartial.slice(index + 1)
      if (line.length > 0 && stderrLines.length < 500) stderrLines.push(line)
    }
  })
  let spawnError: Error | undefined
  child.on('error', (error: Error) => { spawnError = error })

  const client = new JsonRpcClient(child.stdout, child.stdin)
  client.start()

  const diagnostics = (): string[] => stderrLines.filter(line => DIAGNOSTIC_PATTERN.test(line))

  const fail = async (error: unknown): Promise<never> => {
    await stopChild(child)
    rmSync(overlay.dir, { recursive: true, force: true })
    const detail = diagnostics().slice(0, 8).join('\n')
    const reason = error instanceof Error ? error.message : String(error)
    throw new Error(`${reason}${detail.length > 0 ? `\n--- dsh diagnostics ---\n${detail}` : ''}`)
  }

  let init: { serverInfo?: ServerInfo; capabilities?: unknown }
  try {
    const signal = AbortSignal.timeout(60_000)
    init = await client.request('initialize', {
      cwd: target.cwd,
      provider: route.provider,
      model: route.model,
      ...(route.reasoningEffort === undefined ? {} : { reasoningEffort: route.reasoningEffort }),
      approvalRequests: true,
      capabilities: { userQuestions: true },
    }, { signal }) as typeof init
  } catch (error) {
    // distinguish spawn failure and aborts
    const reason = spawnError !== undefined ? spawnError : error
    return fail(reason)
  }

  const serverInfo = init?.serverInfo ?? {}
  const capabilities = init?.capabilities ?? {}

  let closed = false
  const close = async (): Promise<void> => {
    if (closed) return
    closed = true
    // Fire the graceful shutdown, then wait for the child to leave; signals are the fallback.
    client.request('shutdown', {}, { signal: AbortSignal.timeout(2000) }).catch(() => { /* exit below */ })
    if (!await waitForExit(child, 2500)) await stopChild(child)
    rmSync(overlay.dir, { recursive: true, force: true })
  }

  return {
    target, mode, route, child, client, serverInfo, capabilities,
    overlayPath: overlay.path, overlayText: overlay.text, stderrLines, diagnostics, close,
  }
}
