import { connect } from '../dsh/connection.js'
import type { ConnectionMode } from '../dsh/connection.js'
import type { ConfigOverrides, ResolvedProfile } from '../types.js'

export interface ProbeOptions {
  profile: ResolvedProfile
  mode: ConnectionMode
  bridgePath?: string
  configOverrides?: ConfigOverrides
  /** Extra writable roots (`--add-dir`) merged into the overlay's sandbox policy. */
  additionalWritableRoots?: readonly string[]
  /** Generation budget forwarded to `initialize` (`--max-tokens`). */
  maxTokens?: number
  json: boolean
  showOverlay: boolean
}

export async function runProbe(options: ProbeOptions): Promise<number> {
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
    console.error(`probe failed: ${error instanceof Error ? error.message : String(error)}`)
    return 1
  }
  // `connect()` handed the child and the overlay temp directory to us and detached its
  // startup handlers, so an interrupt while the report prints (or while `close()` waits for
  // the child) would otherwise leave both behind. The listeners stop the child, remove the
  // overlay through `close()` and then exit; they are detached again in the `finally`.
  const active = connection
  let interrupted: NodeJS.Signals | undefined
  const onSignal = (signal: NodeJS.Signals): void => {
    if (interrupted !== undefined) return
    interrupted = signal
    void active.close().catch(() => { /* already gone */ }).finally(() => {
      process.exit(signal === 'SIGINT' ? 130 : signal === 'SIGHUP' ? 129 : 143)
    })
  }
  const onSigint = (): void => { onSignal('SIGINT') }
  const onSigterm = (): void => { onSignal('SIGTERM') }
  const onSighup = (): void => { onSignal('SIGHUP') }
  process.once('SIGINT', onSigint)
  process.once('SIGTERM', onSigterm)
  process.once('SIGHUP', onSighup)
  try {
    const caps = active.capabilities as { dshTui?: { version?: number; methods?: string[] } } | undefined
    const report = {
      profile: options.profile.name,
      dshProfile: options.profile.dshProfile,
      mode: options.mode,
      cwd: options.profile.cwd,
      route: active.route,
      serverInfo: active.serverInfo,
      bridge: caps?.dshTui ?? null,
      overlay: active.overlaySummary,
      diagnostics: active.diagnostics(),
      // `--overlay` in JSON mode: the requested overlay text travels inside the object, so
      // stdout stays one JSON document a caller can `JSON.parse` (a plain-text block
      // appended after it broke every machine-readable consumer — review B10).
      ...(options.json && options.showOverlay
        ? { overlayPath: active.overlayPath, overlayText: active.overlayText }
        : {}),
    }
    if (options.json) {
      console.log(JSON.stringify(report, null, 2))
    } else {
      console.log(`profile:    ${report.profile} (dsh profile ${report.dshProfile}, ${report.mode})`)
      console.log(`cwd:        ${report.cwd}`)
      console.log(`route:      ${report.route.provider}/${report.route.model}${report.route.reasoningEffort === undefined ? '' : ` · effort ${report.route.reasoningEffort}`}`)
      console.log(`server:     ${report.serverInfo.name ?? '?'} ${report.serverInfo.version ?? ''}`.trimEnd())
      console.log(`bridge:     ${report.bridge === null ? 'stock SDK server (no extensions)' : `v${report.bridge.version ?? '?'} — ${(report.bridge.methods ?? []).join(', ')}`}`)
      const overridden = (report.overlay.overridden ?? []).length > 0 ? report.overlay.overridden.join(', ') : 'none'
      const ignoredOverrides = (report.overlay.ignoredOverrides ?? []).length > 0 ? ` · ignored ${report.overlay.ignoredOverrides.join(', ')}` : ''
      console.log(`overlay:    disabled ${report.overlay.disabled.length > 0 ? report.overlay.disabled.join(', ') : 'none'} · inserted ${report.overlay.inserted.length > 0 ? report.overlay.inserted.join(', ') : 'none'} · overridden ${overridden}${ignoredOverrides}`)
      if (report.diagnostics.length === 0) {
        console.log('diagnostics: none')
      } else {
        console.log('diagnostics:')
        for (const line of report.diagnostics.slice(0, 12)) console.log(`  ${line}`)
      }
    }
    // Human mode prints the overlay as a trailing block; JSON mode already carries it in
    // the report object above, so nothing follows the JSON document on stdout.
    if (options.showOverlay && !options.json) console.log(`\n--- overlay (${active.overlayPath}) ---\n${active.overlayText}`)
    await active.close()
    return 0
  } finally {
    process.removeListener('SIGINT', onSigint)
    process.removeListener('SIGTERM', onSigterm)
    process.removeListener('SIGHUP', onSighup)
  }
}
