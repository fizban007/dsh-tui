import { spawn } from 'node:child_process'
import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import { once } from 'node:events'
import { rmSync } from 'node:fs'
import { JsonRpcClient } from '../protocol/client.js'
import { summarizeOverlay, writeOverlay, type OverlayOptions, type OverlaySummary } from '../launch/overlay.js'
import { environmentSecretValues, redactSecrets } from '../core/redact.js'
import type { TuiClientContext } from '../core/bridge-contract.js'
import { defaultRouteFromDump, readProfileDumpAsync } from './profile.js'
import { dshBin, dshCliVersion, dshProcessEnv } from './spawn.js'
import type { ConfigOverrides, DshRow, ModelRoute, ResolvedProfile, ServerInfo } from '../types.js'

export { probeTuiTty, tuiClientContext } from './client-context.js'

export type ConnectionMode = 'bridge' | 'stock'

export interface ConnectOptions {
  profile: ResolvedProfile
  /** Defaults to 'bridge' when a bridge path is supplied, otherwise 'stock'. */
  mode?: ConnectionMode
  bridgePath?: string
  /** Per-row config overrides the overlay applies (row id → config values). */
  configOverrides?: ConfigOverrides
  /** Extra writable roots (`--add-dir`) merged into the overlay's sandbox policy. */
  additionalWritableRoots?: readonly string[]
  /** Generation budget forwarded to `initialize` (`--max-tokens`). */
  maxTokens?: number
  /** Interactive-client opt-in for the bridge's `tuiControl` reverse-RPC service. */
  uiControl?: boolean
  /** Generic interactive-client facts reported only when {@link uiControl} is enabled. */
  clientContext?: TuiClientContext
  /**
   * Aborts the connection attempt (v0.6.2 startup audit H1/H2): an aborted signal kills any
   * spawned `dsh --dump-config` or `dsh` server child at once, removes the overlay temp dir
   * and rejects with `connectAbortedError()` instead of waiting for the boot or the 60 s
   * initialize timeout.
   */
  signal?: AbortSignal
}

/** The error an aborted `connect()` rejects with (`code: 'ABORTED'`). */
export function connectAbortedError(): Error {
  const error = new Error('connect was aborted')
  error.name = 'AbortError'
  ;(error as Error & { code?: string }).code = 'ABORTED'
  return error
}

/**
 * The `initialize` request parameters for one connection.
 *
 * `maxTokens` (`--max-tokens`) rides here: the SDK server accepts it as a positive safe
 * integer and applies it to every turn's generation budget. Absent when the flag was not
 * given, so the server's own default stands.
 */
export function initializeParams(
  profile: ResolvedProfile,
  route: ModelRoute,
  options: { maxTokens?: number; uiControl?: boolean; clientContext?: TuiClientContext } = {},
): Record<string, unknown> {
  return {
    cwd: profile.cwd,
    provider: route.provider,
    model: route.model,
    ...(route.reasoningEffort === undefined ? {} : { reasoningEffort: route.reasoningEffort }),
    ...(options.maxTokens === undefined ? {} : { maxTokens: options.maxTokens }),
    approvalRequests: true,
    capabilities: { userQuestions: true, ...(options.uiControl === true ? { uiControl: true } : {}) },
    ...(options.uiControl === true && options.clientContext !== undefined ? { clientContext: options.clientContext } : {}),
  }
}

export interface ConnectionExit {
  code: number | null
  signal: NodeJS.Signals | null
}

export interface Connection {
  profile: ResolvedProfile
  mode: ConnectionMode
  route: ModelRoute
  child: ChildProcessWithoutNullStreams
  client: JsonRpcClient
  serverInfo: ServerInfo
  /** Installed `@deepseek-ai/dsh` CLI version when it can be resolved from the binary. */
  dshVersion?: string
  capabilities: unknown
  overlayPath: string
  overlayText: string
  overlaySummary: OverlaySummary
  /** Composed profile rows from `dsh --dump-config` (gates profile-specific capabilities, e.g. native commands). */
  rows?: DshRow[]
  stderrLines: string[]
  protocolWarnings: string[]
  /** Registers a callback for an unexpected child exit (not our own close/shutdown). */
  onExit(handler: (exit: ConnectionExit) => void): void
  diagnostics(): string[]
  close(): Promise<void>
}

const DIAGNOSTIC_PATTERN = /pending|failed to import|did not activate|error|warn|protocol|malformed|crash|exited/i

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

/**
 * Kill a spawned child and every descendant that inherited its stdio pipes (v0.6.6 A02).
 *
 * The child is spawned as its own process group on POSIX, so signalling `-pid` reaches a
 * wrapper script's grandchildren (`sleep`, an `exec`'d server) along with the child itself.
 * Without the group kill a grandchild holding the inherited stdout/stderr pipes keeps the
 * Node event loop alive past `dst exec --timeout` even after the child itself is gone.
 */
function killChildTree(child: ChildProcessWithoutNullStreams, signal: NodeJS.Signals): void {
  const pid = child.pid
  if (process.platform !== 'win32' && typeof pid === 'number' && pid > 0) {
    try { process.kill(-pid, signal) } catch { /* group already gone */ }
  }
  try { child.kill(signal) } catch { /* already gone */ }
}

/**
 * Release every parent-side handle a child holds (v0.6.6 A02): destroying the stdio pipes and
 * unref-ing the child means a lingering grandchild that inherited them can never keep the
 * Node event loop alive past the caller's deadline.
 */
function releaseChildStreams(child: ChildProcessWithoutNullStreams): void {
  try { child.stdin?.destroy() } catch { /* already destroyed */ }
  try { child.stdout?.destroy() } catch { /* already destroyed */ }
  try { child.stderr?.destroy() } catch { /* already destroyed */ }
  try { child.unref() } catch { /* already unrefed */ }
}

async function stopChild(child: ChildProcessWithoutNullStreams): Promise<void> {
  if (child.exitCode === null && child.signalCode === null) {
    killChildTree(child, 'SIGTERM')
    await Promise.race([once(child, 'exit'), delay(2000)])
    if (child.exitCode === null && child.signalCode === null) {
      killChildTree(child, 'SIGKILL')
      await Promise.race([once(child, 'exit'), delay(1000)])
    }
  }
  // Reap any group member that outlived the child, then drop the parent-side pipes: a
  // grandchild that inherited them must not keep this process alive after shutdown.
  killChildTree(child, 'SIGKILL')
  releaseChildStreams(child)
}

export async function connect(options: ConnectOptions): Promise<Connection> {
  const { profile } = options
  const callerSignal = options.signal
  const signalAborted = (): boolean => callerSignal?.aborted === true
  if (signalAborted()) throw connectAbortedError()
  // Asynchronous so a launch can overlap the dump with loading the TUI and probing the
  // terminal theme instead of blocking the event loop on `dsh --dump-config`. The caller's
  // signal aborts the dump too (startup audit H1): an aborted launch never waits for it.
  const dump = await readProfileDumpAsync(profile, callerSignal)
  if (signalAborted()) throw connectAbortedError()
  const dshVersion = dshCliVersion()
  const rows = dump.rows
  const fallback = defaultRouteFromDump(rows)
  const provider = profile.provider ?? fallback?.provider
  const model = profile.model ?? fallback?.model
  if (provider === undefined || model === undefined) {
    throw new Error(`profile "${profile.name}" (dsh profile ${profile.dshProfile}) has no provider/model; set them in config or pass --provider/--model`)
  }
  const reasoningEffort = profile.effort ?? fallback?.reasoningEffort
  const route: ModelRoute = { provider, model, ...(reasoningEffort === undefined ? {} : { reasoningEffort }) }

  const mode: ConnectionMode = options.mode ?? (options.bridgePath === undefined ? 'stock' : 'bridge')
  const overlayOptions: OverlayOptions = {
    mode,
    ...(mode === 'bridge' && options.bridgePath !== undefined ? { bridgePath: options.bridgePath } : {}),
    ...(options.configOverrides === undefined ? {} : { configOverrides: options.configOverrides }),
    ...(options.additionalWritableRoots === undefined ? {} : { additionalWritableRoots: options.additionalWritableRoots }),
  }
  const overlay = writeOverlay(profile, rows, overlayOptions)
  const overlaySummary = summarizeOverlay(rows, overlayOptions)
  // The overlay lives in a fresh temp directory until `close()` removes it. Between here
  // and the successful return, a signal (or any thrown error) would otherwise leave it in
  // `/tmp` forever, so a startup-only handler stops the child we just spawned, removes the
  // directory and exits: the ownership passes to the caller once `connect()` resolves and
  // the handlers are detached right then.
  let overlayRemoved = false
  const removeOverlay = (): void => {
    // The exit listener is a backstop only: once the directory is gone (close() or fail()),
    // there is nothing left for it to remove.
    process.removeListener('exit', removeOverlay)
    if (overlayRemoved) return
    overlayRemoved = true
    rmSync(overlay.dir, { recursive: true, force: true })
  }
  // A crash, or a `process.exit()` between here and `close()`, would otherwise strand the
  // overlay directory in the temp dir forever. `exit` listeners run synchronously, so the
  // plain `rmSync` still happens; `removeOverlay` detaches this listener when it runs.
  process.once('exit', removeOverlay)
  let childRef: ChildProcessWithoutNullStreams | undefined
  let startupDone = false
  const startupExitCode = (signal: NodeJS.Signals): number => {
    if (signal === 'SIGINT') return 130
    if (signal === 'SIGHUP') return 129
    return 143
  }
  const onStartupSignal = (signal: NodeJS.Signals): void => {
    if (startupDone) return
    startupDone = true
    detachStartupSignals()
    if (childRef !== undefined) {
      killChildTree(childRef, 'SIGKILL')
      releaseChildStreams(childRef)
    }
    removeOverlay()
    process.exit(startupExitCode(signal))
  }
  const onStartupSigint = (): void => { onStartupSignal('SIGINT') }
  const onStartupSigterm = (): void => { onStartupSignal('SIGTERM') }
  const onStartupSighup = (): void => { onStartupSignal('SIGHUP') }
  const detachStartupSignals = (): void => {
    process.removeListener('SIGINT', onStartupSigint)
    process.removeListener('SIGTERM', onStartupSigterm)
    process.removeListener('SIGHUP', onStartupSighup)
  }
  // A caller that supplies a signal owns cancellation (`dst exec`'s `--timeout` and signal
  // handlers, the CLI boot handler): installing a second `process.exit()` handler here
  // would steal the signal from it and kill the process before the caller can emit its
  // structured aborted/timeout record (v0.6.4 M04). The abort listener below kills the
  // child, removes the overlay and rejects with `connectAbortedError()` instead.
  if (callerSignal === undefined) {
    process.once('SIGINT', onStartupSigint)
    process.once('SIGTERM', onStartupSigterm)
    process.once('SIGHUP', onStartupSighup)
  }

  // Our overlay goes last so its disabled rows, inserts and CLI-flag config overrides
  // win over the profile and over any user-configured `--patch` files.
  const args = ['--profile', profile.dshProfile]
  for (const patch of profile.patches) args.push('--patch', patch)
  args.push('--patch', overlay.path)
  const childEnv = dshProcessEnv(profile)
  // Diagnostics are collected and displayed in several places (`/diag`, `probe`, `raw`,
  // startup errors), so redact at this one boundary: the secrets are scanned from the
  // very object the child is spawned with (`childEnv`), so anything the launcher adds
  // to it is covered along with the inherited and profile values.
  const secrets = environmentSecretValues(childEnv)
  const child = spawn(dshBin(), args, {
    cwd: profile.cwd,
    env: childEnv,
    stdio: ['pipe', 'pipe', 'pipe'],
    // Own process group on POSIX (v0.6.6 A02): a wrapper script around `dsh` leaves its
    // grandchildren holding the inherited stdio pipes open after the wrapper is killed, which
    // kept the CLI alive past `--timeout` until they exited on their own. A process group
    // lets the whole tree be reaped at once.
    detached: process.platform !== 'win32',
  })
  childRef = child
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
      if (line.length > 0 && stderrLines.length < 500) stderrLines.push(redactSecrets(line, secrets))
    }
  })
  let spawnError: Error | undefined
  child.on('error', (error: Error) => { spawnError = error })

  const protocolWarnings: string[] = []
  let expectedExit = false
  let lastExit: ConnectionExit | undefined
  const exitHandlers: Array<(exit: ConnectionExit) => void> = []
  child.on('exit', (code, signal) => {
    lastExit = { code, signal }
    if (expectedExit) return
    for (const handler of [...exitHandlers]) {
      try { handler(lastExit) } catch { /* a consumer bug must not break exit handling */ }
    }
  })
  const onExit = (handler: (exit: ConnectionExit) => void): void => {
    if (lastExit !== undefined && !expectedExit) { handler(lastExit); return }
    exitHandlers.push(handler)
  }

  // Aborting the caller's signal kills the just-spawned `dsh` at once, removes the overlay
  // and rejects the pending `initialize` (v0.6.2 startup audit H1/H2): an exited or
  // cancelled launch must return to the shell immediately, not wait out the boot or the
  // 60 s initialize timeout.
  let aborted = false
  let rejectAbort: ((error: Error) => void) | undefined
  const abortPromise = new Promise<never>((_, reject) => { rejectAbort = reject })
  // Nobody awaits `abortPromise` once `initialize` already won the race: keep its rejection
  // from surfacing as an unhandled rejection.
  void abortPromise.catch(() => {})
  const onCallerAbort = (): void => {
    aborted = true
    expectedExit = true
    startupDone = true
    detachStartupSignals()
    killChildTree(child, 'SIGKILL')
    releaseChildStreams(child)
    removeOverlay()
    rejectAbort?.(connectAbortedError())
  }
  if (callerSignal !== undefined) {
    if (callerSignal.aborted) onCallerAbort()
    else callerSignal.addEventListener('abort', onCallerAbort, { once: true })
  }
  const detachCallerAbort = (): void => {
    callerSignal?.removeEventListener('abort', onCallerAbort)
  }

  const client = new JsonRpcClient(child.stdout, child.stdin)
  client.start()
  client.onProtocolError((line) => {
    if (protocolWarnings.length < 50) {
      protocolWarnings.push(redactSecrets(line, secrets).slice(0, 200))
      if (stderrLines.length < 500) stderrLines.push(`protocol warning: ignored malformed JSON-RPC line (${line.length} bytes)`)
    }
  })

  const diagnostics = (): string[] => stderrLines.filter(line => DIAGNOSTIC_PATTERN.test(line))

  const fail = async (error: unknown): Promise<never> => {
    expectedExit = true
    startupDone = true
    detachCallerAbort()
    detachStartupSignals()
    await stopChild(child)
    removeOverlay()
    const detail = diagnostics().slice(0, 8).join('\n')
    const reason = error instanceof Error ? error.message : String(error)
    throw new Error(`${reason}${detail.length > 0 ? `\n--- dsh diagnostics ---\n${detail}` : ''}`)
  }

  let init: { serverInfo?: ServerInfo; capabilities?: unknown }
  try {
    const timeoutSignal = AbortSignal.timeout(60_000)
    // A caller abort (startup audit H1/H2) rejects the race immediately; the waiting
    // `initialize` loses and its rejection is absorbed by `Promise.race`.
    const signal = callerSignal === undefined ? timeoutSignal : AbortSignal.any([timeoutSignal, callerSignal])
    init = await Promise.race([
      client.request('initialize', initializeParams(profile, route, {
        ...(options.maxTokens === undefined ? {} : { maxTokens: options.maxTokens }),
        ...(options.uiControl === undefined ? {} : { uiControl: options.uiControl }),
        ...(options.clientContext === undefined ? {} : { clientContext: options.clientContext }),
      }), { signal }),
      abortPromise,
    ]) as typeof init
  } catch (error) {
    if (aborted) {
      // The abort handler already killed the child and removed the overlay: reject cleanly
      // without waiting for a graceful stop.
      detachCallerAbort()
      // `onCallerAbort` already killed the tree and dropped the pipes; releasing again is
      // idempotent and covers an abort that landed before the handler ran (v0.6.6 A02).
      releaseChildStreams(child)
      removeOverlay()
      throw connectAbortedError()
    }
    // distinguish spawn failure and aborts
    const reason = spawnError !== undefined ? spawnError : error
    return fail(reason)
  }
  detachCallerAbort()

  const serverInfo = init?.serverInfo ?? {}
  const capabilities = init?.capabilities ?? {}

  let closed = false
  const close = async (): Promise<void> => {
    if (closed) return
    closed = true
    expectedExit = true
    // Fire the graceful shutdown, then wait for the child to leave; signals are the fallback.
    client.request('shutdown', {}, { signal: AbortSignal.timeout(2000) }).catch(() => { /* exit below */ })
    if (!await waitForExit(child, 2500)) await stopChild(child)
    else {
      // A graceful exit can still leave an inherited pipe held by a grandchild (v0.6.6 A02).
      killChildTree(child, 'SIGKILL')
      releaseChildStreams(child)
    }
    removeOverlay()
  }

  // Connected: the caller owns the child and the overlay now, so the temporary startup
  // signal handlers stand down (a later signal is the event loop's business).
  startupDone = true
  detachStartupSignals()

  return {
    profile, mode, route, child, client, serverInfo, capabilities,
    ...(dshVersion === undefined ? {} : { dshVersion }),
    overlayPath: overlay.path, overlayText: overlay.text, overlaySummary, rows,
    stderrLines, protocolWarnings, onExit, diagnostics, close,
  }
}
