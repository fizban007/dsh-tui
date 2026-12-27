/**
 * @alex/dsh-emacs — Cordis bundle row that exposes the interactive TUI's
 * generic `tuiControl` service over a private local Unix socket.
 *
 * `ctx.inject(['tuiControl'], ...)` keeps the bridge dormant until an
 * interactive dsh-tui client opts into uiControl during initialize. Headless
 * `dst exec`/`dst raw`, `--stock` and `dsh web` runs provide no tuiControl, so
 * they create no runtime directory, socket or sidecar. When tuiControl is
 * retracted (bridge shutdown) or this row is disabled live in `/plugins`, the
 * effect cleanup closes the server and unlinks both files.
 */
import {
  buildMetadata,
  createInstanceKey,
  cwdFromContext,
  ensureRuntimeDir,
  instancePaths,
  pruneStaleInstances,
  removeInstanceFiles,
  resolveRuntimeDir,
  writeMetadataAtomic,
} from './src/registry.js'
import { startSocketServer } from './src/socket-server.js'

/** Stable Cordis plugin name (also the default `/plugins` row id). */
export const name = 'emacs-tui-bridge'

function errorMessage(error) {
  return error instanceof Error && error.message.length > 0 ? error.message : String(error ?? '')
}

function warn(ctx, message, error) {
  const detail = error === undefined ? '' : errorMessage(error)
  const line = `[emacs-tui-bridge] ${message}${detail.length > 0 ? `: ${detail}` : ''}`
  try {
    const logger = typeof ctx?.logger === 'function' ? ctx.logger('emacs-tui-bridge') : ctx?.logger
    if (typeof logger?.warn === 'function') {
      logger.warn(line)
      return
    }
  } catch {
    /* fall through to the stderr warning */
  }
  try {
    console.warn(line)
  } catch {
    /* never escape startup on logging */
  }
}

function configuredMs(config, key) {
  const value = config?.[key]
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined
}

function readTuiControl(subCtx) {
  try {
    const service = typeof subCtx?.get === 'function' ? subCtx.get('tuiControl') : undefined
    if (service !== undefined) return service
  } catch {
    /* fall back to direct property access */
  }
  try {
    return subCtx?.tuiControl
  } catch {
    return undefined
  }
}

/**
 * Create one instance lifecycle: async startup (never throws into the caller),
 * and an idempotent close that waits for startup and removes all files.
 */
function startBridge(ctx, tuiControl, config) {
  let closed = false
  let handle
  let paths
  let closePromise

  const startup = (async () => {
    try {
      const dir = ensureRuntimeDir(resolveRuntimeDir(config ?? {}))
      pruneStaleInstances(dir)
      const clientInfo = tuiControl?.clientInfo ?? {}
      const dshPid = process.pid
      const key = createInstanceKey(clientInfo.pid, dshPid)
      paths = instancePaths(dir, key)
      const metadata = buildMetadata({
        socketPath: paths.socketPath,
        clientInfo,
        dshPid,
        cwd: cwdFromContext(ctx),
      })
      const idleTimeoutMs = configuredMs(config, 'idleTimeoutMs')
      const requestTimeoutMs = configuredMs(config, 'requestTimeoutMs')
      handle = await startSocketServer({
        socketPath: paths.socketPath,
        context: { tuiControl, instance: metadata },
        ...(idleTimeoutMs === undefined ? {} : { idleTimeoutMs }),
        ...(requestTimeoutMs === undefined ? {} : { requestTimeoutMs }),
      })
      if (closed) {
        await handle.close()
        handle = undefined
        removeInstanceFiles(paths.socketPath, paths.metaPath)
        return
      }
      writeMetadataAtomic(paths.metaPath, metadata)
      if (closed) {
        await handle.close()
        handle = undefined
        removeInstanceFiles(paths.socketPath, paths.metaPath)
      }
    } catch (error) {
      if (handle !== undefined) {
        try {
          await handle.close()
        } catch {
          /* best-effort close */
        }
        handle = undefined
      }
      if (paths !== undefined) {
        try {
          removeInstanceFiles(paths.socketPath, paths.metaPath)
        } catch {
          /* best-effort cleanup */
        }
      }
      if (!closed) warn(ctx, 'could not start the bridge; failing closed', error)
    }
  })()

  const close = () => {
    if (closePromise !== undefined) return closePromise
    closed = true
    closePromise = (async () => {
      await startup.catch(() => {})
      if (handle !== undefined) {
        try {
          await handle.close()
        } catch {
          /* best-effort close */
        }
        handle = undefined
      }
      if (paths !== undefined) {
        try {
          removeInstanceFiles(paths.socketPath, paths.metaPath)
        } catch (error) {
          warn(ctx, 'could not remove bridge files on teardown', error)
        }
      }
    })()
    return closePromise
  }

  return { startup, close }
}

/**
 * Cordis entry point. Registration itself is synchronous and side-effect free;
 * all filesystem and socket work begins only when `tuiControl` is provided.
 */
export function apply(ctx, config = {}) {
  try {
    ctx.inject(['tuiControl'], (subCtx) => {
      const tuiControl = readTuiControl(subCtx)
      if (tuiControl === undefined) {
        warn(subCtx ?? ctx, 'tuiControl was injected but is unavailable; failing closed')
        return
      }
      let bridge
      try {
        bridge = startBridge(subCtx, tuiControl, config)
      } catch (error) {
        warn(subCtx ?? ctx, 'could not initialize the bridge; failing closed', error)
        return
      }
      try {
        subCtx.effect(() => async () => {
          await bridge.close()
        }, 'emacs-tui-bridge')
      } catch (error) {
        warn(subCtx ?? ctx, 'could not register teardown effect', error)
        void bridge.close()
      }
    })
  } catch (error) {
    warn(ctx, 'could not register tuiControl consumer; failing closed', error)
  }
}
