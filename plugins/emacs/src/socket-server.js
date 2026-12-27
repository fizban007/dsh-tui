/**
 * Local Unix-domain socket server carrying newline-delimited JSON requests for
 * one Emacs bridge instance. Connections are cheap and may pipeline several
 * lines; replies are serialized in request order and bounded by per-request
 * aborts plus idle-read and server teardown timers.
 */
import { chmodSync, unlinkSync } from 'node:fs'
import { createServer } from 'node:net'
import { StringDecoder } from 'node:string_decoder'
import {
  IDLE_TIMEOUT_MS,
  LINE_TOO_LARGE_RESPONSE,
  MAX_LINE_BYTES,
  REQUEST_TIMEOUT_MS,
  REQUEST_TIMEOUT_RESPONSE,
  dispatchRequest,
  requestIdOf,
  withRequestId,
} from './protocol.js'

const TOO_LARGE_LINE = `${JSON.stringify(LINE_TOO_LARGE_RESPONSE)}\n`
const FORCE_CLOSE_GRACE_MS = 1_000

function positiveMs(value, fallback) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : fallback
}

function writeResponse(socket, response) {
  if (socket.destroyed || !socket.writable) return
  try {
    socket.write(`${JSON.stringify(response)}\n`)
  } catch {
    try { socket.destroy() } catch { /* already gone */ }
  }
}

function errorText(error) {
  return error instanceof Error && error.message.length > 0 ? error.message : String(error ?? 'internal error')
}

/**
 * Start the bridge socket server.
 * @param {object} options
 * @param {string} options.socketPath absolute Unix socket path
 * @param {{ tuiControl: object, instance: object }} options.context bridge context
 * @param {number} [options.idleTimeoutMs]
 * @param {number} [options.requestTimeoutMs]
 * @param {number} [options.maxLineBytes]
 */
export async function startSocketServer(options) {
  const socketPath = options?.socketPath
  if (typeof socketPath !== 'string' || socketPath.length === 0) {
    throw new Error('socketPath must be a non-empty string')
  }
  const context = options.context ?? {}
  const idleTimeoutMs = positiveMs(options.idleTimeoutMs, IDLE_TIMEOUT_MS)
  const requestTimeoutMs = positiveMs(options.requestTimeoutMs, REQUEST_TIMEOUT_MS)
  const maxLineBytes = positiveMs(options.maxLineBytes, MAX_LINE_BYTES)

  const sockets = new Set()
  let closePromise

  function armIdle(state) {
    if (state.closed || state.closing || state.readEnded) return
    if (state.idleTimer !== undefined) clearTimeout(state.idleTimer)
    state.idleTimer = setTimeout(() => {
      state.idleTimer = undefined
      if (state.closed) return
      if (state.controllers.size > 0) {
        armIdle(state)
        return
      }
      state.closing = true
      if (!state.socket.destroyed) state.socket.destroy()
    }, idleTimeoutMs)
    state.idleTimer.unref?.()
  }

  function closeWithTooLarge(state) {
    if (state.closing) return
    state.closing = true
    state.buffer = ''
    if (state.idleTimer !== undefined) {
      clearTimeout(state.idleTimer)
      state.idleTimer = undefined
    }
    state.chain = state.chain.then(() => {
      const socket = state.socket
      if (socket.destroyed) return
      if (socket.writable) {
        try {
          socket.end(TOO_LARGE_LINE)
        } catch {
          socket.destroy()
          return
        }
        state.forceCloseTimer = setTimeout(() => {
          state.forceCloseTimer = undefined
          if (!socket.destroyed) socket.destroy()
        }, FORCE_CLOSE_GRACE_MS)
        state.forceCloseTimer.unref?.()
      } else {
        socket.destroy()
      }
    })
  }

  function makeState(socket) {
    const state = {
      socket,
      decoder: new StringDecoder('utf8'),
      buffer: '',
      closing: false,
      readEnded: false,
      closed: false,
      idleTimer: undefined,
      forceCloseTimer: undefined,
      controllers: new Set(),
      chain: Promise.resolve(),
    }

    const cleanup = () => {
      if (state.closed) return
      state.closed = true
      if (state.idleTimer !== undefined) clearTimeout(state.idleTimer)
      if (state.forceCloseTimer !== undefined) clearTimeout(state.forceCloseTimer)
      state.idleTimer = undefined
      state.forceCloseTimer = undefined
      for (const controller of state.controllers) {
        try { controller.abort(new Error('connection closed')) } catch { /* already aborted */ }
      }
      state.controllers.clear()
      sockets.delete(state)
    }

    const processLine = async (line) => {
      if (state.closed || state.socket.destroyed) return
      if (line.trim().length === 0) return
      let parsed
      try {
        parsed = JSON.parse(line)
      } catch {
        writeResponse(state.socket, { ok: false, code: 'invalid-json', error: 'invalid JSON' })
        armIdle(state)
        return
      }

      const controller = new AbortController()
      state.controllers.add(controller)
      let timeoutTimer
      let response
      try {
        const timeoutPromise = new Promise(resolve => {
          timeoutTimer = setTimeout(() => {
            timeoutTimer = undefined
            try { controller.abort(new Error('request timed out')) } catch { /* already aborted */ }
            resolve({ timedOut: true })
          }, requestTimeoutMs)
          timeoutTimer.unref?.()
        })
        const dispatchPromise = dispatchRequest(parsed, context, controller.signal)
          .then(value => ({ value }), error => ({ error }))
        const outcome = await Promise.race([dispatchPromise, timeoutPromise])
        if (outcome.timedOut === true) {
          response = withRequestId({ ...REQUEST_TIMEOUT_RESPONSE }, requestIdOf(parsed))
        } else if (Object.hasOwn(outcome, 'error')) {
          response = withRequestId(
            { ok: false, code: 'internal-error', error: errorText(outcome.error) },
            requestIdOf(parsed),
          )
        } else {
          response = outcome.value
        }
      } finally {
        if (timeoutTimer !== undefined) clearTimeout(timeoutTimer)
        state.controllers.delete(controller)
      }
      writeResponse(state.socket, response)
      armIdle(state)
    }

    const enqueueLine = (line) => {
      state.chain = state.chain
        .then(() => processLine(line))
        .catch(() => { /* processLine already maps its own failures */ })
    }

    const processBuffer = () => {
      if (state.closing) return
      let newlineIndex
      while ((newlineIndex = state.buffer.indexOf('\n')) !== -1) {
        const line = state.buffer.slice(0, newlineIndex)
        state.buffer = state.buffer.slice(newlineIndex + 1)
        if (Buffer.byteLength(line, 'utf8') > maxLineBytes) {
          closeWithTooLarge(state)
          return
        }
        enqueueLine(line)
      }
      if (Buffer.byteLength(state.buffer, 'utf8') > maxLineBytes) {
        closeWithTooLarge(state)
      }
    }

    socket.on('data', chunk => {
      if (state.closed || state.closing) return
      armIdle(state)
      state.buffer += state.decoder.write(chunk)
      processBuffer()
    })

    socket.on('end', () => {
      if (state.closed) return
      state.readEnded = true
      if (state.idleTimer !== undefined) {
        clearTimeout(state.idleTimer)
        state.idleTimer = undefined
      }
      if (!state.closing && state.buffer.length > 0) {
        const remaining = state.buffer
        state.buffer = ''
        if (Buffer.byteLength(remaining, 'utf8') > maxLineBytes) closeWithTooLarge(state)
        else enqueueLine(remaining)
      }
      state.chain = state.chain.then(() => {
        if (!state.socket.destroyed && state.socket.writable) state.socket.end()
      })
    })

    socket.on('error', () => { /* close cleanup handles the connection */ })
    socket.on('close', cleanup)
    return state
  }

  const server = createServer({ allowHalfOpen: true }, socket => {
    const state = makeState(socket)
    sockets.add(state)
    armIdle(state)
  })

  let listening = false
  async function closeInternal({ removeSocket }) {
    for (const state of [...sockets]) {
      state.closing = true
      if (state.idleTimer !== undefined) clearTimeout(state.idleTimer)
      if (state.forceCloseTimer !== undefined) clearTimeout(state.forceCloseTimer)
      for (const controller of state.controllers) {
        try { controller.abort(new Error('server closing')) } catch { /* already aborted */ }
      }
      if (!state.socket.destroyed) state.socket.destroy()
    }
    if (listening) {
      await new Promise(resolve => {
        try {
          server.close(() => resolve())
        } catch {
          resolve()
        }
      })
    }
    if (removeSocket) {
      try {
        unlinkSync(socketPath)
      } catch (error) {
        if (error?.code !== 'ENOENT') {
          /* the socket directory may already be gone during shutdown */
        }
      }
    }
  }

  try {
    await new Promise((resolve, reject) => {
      const onError = (error) => {
        server.off('listening', onListening)
        reject(error)
      }
      const onListening = () => {
        server.off('error', onError)
        resolve()
      }
      server.once('error', onError)
      server.once('listening', onListening)
      server.listen(socketPath)
    })
    listening = true
    chmodSync(socketPath, 0o600)
  } catch (error) {
    await closeInternal({ removeSocket: listening })
    throw error
  }
  // Runtime server errors after listen (for example a reset peer) must not crash DSH.
  server.on('error', () => {})

  const close = () => {
    if (closePromise !== undefined) return closePromise
    closePromise = closeInternal({ removeSocket: true })
    return closePromise
  }

  return {
    server,
    socketPath,
    async close() {
      await close()
    },
  }
}
