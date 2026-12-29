/** gRPC transport for Flare's turn-boundary continuation service. */
import grpc from '@grpc/grpc-js';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { importHostDsh } from './host-dsh.js';

const { LlmError, attributionHeaders } = await importHostDsh('@deepseek-ai/dsh-llm');

const PROTO_PATH = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'proto', 'continuations.proto');

/**
 * gRPC send/receive message ceiling (`32 MiB`), matching Flare's default
 * `max_body_bytes` and upstream `flare-code`'s client channel limits.
 * `@grpc/grpc-js` defaults the receive limit to 4 MiB, which rejects large
 * `GetCapabilities`/tool-call payloads a Flare server may legally send.
 */
export const MAX_GRPC_MESSAGE_BYTES = 32 * 1024 * 1024;
/**
 * Upper bound on how long a graceful `CancelTurn` write/drain may delay closing a
 * turn stream before `call.cancel()` forces the RPC closed (upstream waits 50 ms).
 */
export const CANCEL_TURN_DRAIN_MS = 50;

/**
 * The generated `ContinuationService` constructor, built on first use.
 *
 * `@grpc/proto-loader` (protobufjs) and its `loadSync` parse of `continuations.proto` are
 * the heaviest synchronous work in this module, and a client that has not made an RPC yet
 * needs neither: the loader is imported and the proto parsed on the first RPC, so loading
 * the plugin does not pay for a transport it may never use (v0.6.2 P5).
 */
let service = undefined;
/** The in-flight load, so two concurrent first RPCs parse the proto once. */
let servicePromise = undefined;
function continuationService() {
  if (service !== undefined) return Promise.resolve(service);
  if (servicePromise === undefined) {
    servicePromise = (async () => {
      const loadedModule = await import('@grpc/proto-loader');
      const protoLoader = loadedModule.default ?? loadedModule;
      const definition = protoLoader.loadSync(PROTO_PATH, {
        keepCase: true,
        longs: String,
        enums: String,
        defaults: true,
        oneofs: true,
      });
      // `loadPackageDefinition` returns a namespace tree the generated proto types cannot
      // describe, so the service constructor is read through an explicit `any` view.
      const loaded = /** @type {any} */ (grpc.loadPackageDefinition(definition));
      service = loaded.flare.continuations.v1.ContinuationService;
      return service;
    })();
    // A failed import/parse must not poison every later call: clear the slot so the next
    // RPC retries.
    servicePromise.catch(() => { servicePromise = undefined; });
  }
  return servicePromise;
}

/** Wrap a gRPC failure in the LLM error vocabulary without losing the transport status. */
function transportError(error, where) {
  if (error instanceof LlmError) return error;
  if (error?.code === grpc.status.CANCELLED || error?.code === grpc.status.ABORTED) {
    return new LlmError(`${where} was aborted`, 'ABORTED', { cause: error });
  }
  if (error?.code === grpc.status.DEADLINE_EXCEEDED) {
    return new LlmError(`${where} timed out`, 'TIMEOUT', { cause: error });
  }
  const failed = new LlmError(
    `${where} failed: ${error?.details ?? error?.message ?? String(error)}`,
    'TRANSPORT',
    { cause: error },
  );
  failed.rebuildable = error?.code === grpc.status.NOT_FOUND || error?.code === grpc.status.FAILED_PRECONDITION;
  return failed;
}

export class FlareClient {
  /**
   * @param {object} options connection configuration.
   * @param {string} options.baseURL Flare host URL, with or without a scheme.
   * @param {string} [options.apiKey] literal bearer token.
   * @param {string} [options.apiKeyEnv] environment variable holding the bearer token.
   * @param {number} [options.timeoutMs] unary RPC deadline.
   * @param {number} [options.maxMessageBytes] gRPC send/receive message ceiling.
   * @param {boolean} [options.noAuth] when true, ignore `apiKey`/`apiKeyEnv` and never read the env.
   */
  constructor({ baseURL, apiKey, apiKeyEnv, timeoutMs, maxMessageBytes, noAuth = false }) {
    const raw = /^[a-z][a-z0-9+.-]*:\/\//i.test(baseURL) ? baseURL : `http://${baseURL}`;
    let url;
    try {
      url = new URL(raw);
    } catch (error) {
      throw new LlmError(`llm-flare: invalid Flare baseURL "${baseURL}"`, 'INVALID_CONFIG', { cause: error });
    }
    const secure = url.protocol === 'https:' || url.protocol === 'grpcs:';
    const port = url.port || (secure ? '443' : '80');
    const target = `${url.hostname}:${port}`;
    this.target = target;
    this.baseURL = `${secure ? 'https' : 'http'}://${target}`;
    this.secure = secure;
    this.timeoutMs = timeoutMs;
    this.maxMessageBytes = Number.isFinite(maxMessageBytes) && maxMessageBytes > 0
      ? Math.trunc(maxMessageBytes)
      : MAX_GRPC_MESSAGE_BYTES;
    // `noAuth` is the credential-free path used by untrusted discovery probes: it must
    // suppress both a literal key and the `apiKeyEnv` environment fallback.
    this.apiKey = noAuth === true
      ? undefined
      : ((typeof apiKey === 'string' && apiKey.length > 0
        ? apiKey
        : (typeof apiKeyEnv === 'string' ? process.env[apiKeyEnv] : undefined)) || undefined);
    /**
     * The grpc service stub, built on the first RPC ({@link ensureClient}): constructing it
     * parses `continuations.proto`, which a client that never makes a call does not need.
     * `undefined` until then (or when a test assigns a stand-in directly).
     * @type {any}
     */
    this.client = undefined;
    /**
     * The in-flight channel construction, so concurrent first RPCs share one channel
     * instead of each constructing (and leaking) their own (startup audit M2).
     * @type {Promise<any> | undefined}
     */
    this.clientPromise = undefined;
    /**
     * Whether `close()` ran. A channel construction still awaiting the proto parse then
     * refuses to build a channel instead of leaking one on a closed client (audit M2).
     */
    this.closed = false;
  }

  /**
   * The grpc service stub, creating the channel (and parsing the proto) on first use.
   *
   * Callers use `this.client ?? await this.ensureClient()`: once the stub exists the `??`
   * short-circuits, so no await runs and an RPC still reaches its first write in the same
   * turn (a signal aborted right after the call cancels the stream instead of racing it).
   *
   * Concurrent callers share one construction promise, so two parallel first RPCs open one
   * channel rather than two (the loser used to overwrite the field and leak its channel,
   * startup audit M2). A `close()` landing while the lazy proto load is still in flight sets
   * `closed`, and the construction then rejects without ever creating a channel.
   */
  async ensureClient() {
    if (this.client !== undefined) return this.client;
    if (this.clientPromise === undefined) {
      if (this.closed) throw new LlmError('Flare client was closed', 'ABORTED');
      const promise = (async () => {
        const service = await continuationService();
        if (this.closed) throw new LlmError('Flare client was closed', 'ABORTED');
        if (this.client === undefined) this.client = this.buildChannel(service);
        return this.client;
      })();
      this.clientPromise = promise;
      const clear = () => {
        if (this.clientPromise === promise) this.clientPromise = undefined;
      };
      promise.then(clear, clear);
    }
    return await this.clientPromise;
  }

  /**
   * Build the grpc channel stub for one generated service constructor. A method so a test
   * can count channels without opening real sockets.
   * @param {any} service the generated `ContinuationService` constructor
   */
  buildChannel(service) {
    return new service(
      this.target,
      this.secure ? grpc.credentials.createSsl() : grpc.credentials.createInsecure(),
      {
        'grpc.max_receive_message_length': this.maxMessageBytes,
        'grpc.max_send_message_length': this.maxMessageBytes,
      },
    );
  }

  /** Build fresh metadata for one request. */
  metadata() {
    const metadata = new grpc.Metadata();
    for (const [key, value] of Object.entries(attributionHeaders())) metadata.add(key, value);
    if (this.apiKey !== undefined) metadata.add('authorization', `Bearer ${this.apiKey}`);
    return metadata;
  }

  /** One unary RPC with cancellation and a bounded deadline. */
  async unary(method, request, signal) {
    if (signal?.aborted) throw new LlmError('Flare request was aborted', 'ABORTED');
    const client = this.client ?? await this.ensureClient();
    if (signal?.aborted) throw new LlmError('Flare request was aborted', 'ABORTED');
    return await new Promise((resolve, reject) => {
      let call;
      const onAbort = () => {
        try { call?.cancel(); } catch {}
      };
      const done = (error, result) => {
        signal?.removeEventListener('abort', onAbort);
        if (error) reject(transportError(error, `Flare ${method}`));
        else resolve(result);
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      try {
        call = client[method](request, this.metadata(), { deadline: Date.now() + this.timeoutMs }, done);
      } catch (error) {
        signal?.removeEventListener('abort', onAbort);
        reject(transportError(error, `Flare ${method}`));
      }
    });
  }

  getCapabilities(signal) {
    return this.unary('getCapabilities', {}, signal);
  }

  createContinuation(request, signal) {
    return this.unary('createContinuation', request, signal);
  }

  deleteContinuation(continuationId, signal, options = {}) {
    const request = { continuation_id: continuationId };
    if (options.evictPrefixCache === true) request.evict_prefix_cache = true;
    if (typeof options.evictStopContinuationId === 'string' && options.evictStopContinuationId.length > 0) {
      request.evict_stop_continuation_id = options.evictStopContinuationId;
    }
    return this.unary('deleteContinuation', request, signal);
  }

  /**
   * Stream incremental Append chunks for one zero-decode background prefill.
   * @param header AppendHeader payload.
   * @param chunks async iterable yielding AppendChunk payloads.
   * @param signal cancellation signal.
   * @returns the single AppendResponse.
   */
  async append(header, chunks, signal) {
    if (signal?.aborted) throw new LlmError('Flare append was aborted', 'ABORTED');
    const client = this.client ?? await this.ensureClient();
    if (signal?.aborted) throw new LlmError('Flare append was aborted', 'ABORTED');

    let call;
    let settled = false;
    let resolveDone;
    let rejectDone;
    let wakeSettled;
    const done = new Promise((resolve, reject) => {
      resolveDone = resolve;
      rejectDone = reject;
    });
    // `done` can reject from the unary callback, a stream `error`, or an abort while the
    // header or a chunk is still being written — before any `await done` is reached. A
    // rejection nobody is awaiting yet would surface as an unhandled rejection and take
    // the whole host process down, so a no-op handler is attached the moment the promise
    // exists. `await done` below still rethrows the exact error when it gets there.
    done.catch(() => {});
    const settledSignal = new Promise((resolve) => { wakeSettled = resolve; });
    const drainWaiters = new Set();
    const wakeDrainWaiters = () => {
      for (const wake of [...drainWaiters]) wake();
    };
    const settleError = (error) => {
      if (settled) return;
      settled = true;
      wakeSettled();
      wakeDrainWaiters();
      rejectDone(error);
    };
    const settleResponse = (response) => {
      if (settled) return;
      settled = true;
      wakeSettled();
      wakeDrainWaiters();
      resolveDone(response);
    };
    const onCallError = (error) => {
      settleError(transportError(error, 'Flare append'));
    };
    const onAbort = () => {
      if (settled) return;
      settleError(new LlmError('Flare append was aborted', 'ABORTED'));
      try { call?.cancel(); } catch {}
    };
    const waitForDrain = () => new Promise((resolve) => {
      if (settled || signal?.aborted) {
        resolve(undefined);
        return;
      }
      let finished = false;
      const finish = () => {
        if (finished) return;
        finished = true;
        call.removeListener('drain', finish);
        call.removeListener('error', finish);
        call.removeListener('close', finish);
        call.removeListener('finish', finish);
        drainWaiters.delete(finish);
        resolve(undefined);
      };
      call.once('drain', finish);
      call.on('error', finish);
      call.on('close', finish);
      call.on('finish', finish);
      drainWaiters.add(finish);
    });
    const writeFrame = async (payload) => {
      if (settled || signal?.aborted) return;
      let returned;
      let callbackDone = false;
      let callbackError;
      let resolveWrite;
      let rejectWrite;
      const writePromise = new Promise((resolve, reject) => {
        resolveWrite = resolve;
        rejectWrite = reject;
      });
      const finishWrite = () => {
        if (!callbackDone) return;
        if (callbackError) rejectWrite(transportError(callbackError, 'Flare append'));
        else resolveWrite(returned);
      };
      try {
        returned = call.write(payload, (error) => {
          callbackDone = true;
          callbackError = error;
          // A synchronous callback runs before `returned` is assigned; `finishWrite()`
          // is called again below once the return value is known.
          if (returned !== undefined || error) finishWrite();
        });
      } catch (error) {
        rejectWrite(transportError(error, 'Flare append'));
      }
      // Register the drain waiter before awaiting the write callback: grpc-js may emit
      // `drain` immediately when a buffered write completes, and a dead/errored stream
      // must release the waiter instead of hanging forever.
      const drainWait = returned === false && !settled && !signal?.aborted
        ? waitForDrain()
        : undefined;
      if (callbackDone) finishWrite();
      const outcome = /** @type {{ kind: 'written', result: boolean | undefined } | { kind: 'error', error: any } | { kind: 'settled' }} */ (await Promise.race([
        writePromise.then(
          result => ({ kind: 'written', result }),
          error => ({ kind: 'error', error }),
        ),
        settledSignal.then(() => ({ kind: 'settled' })),
      ]));
      if (outcome.kind === 'error') throw outcome.error;
      if (outcome.kind === 'written' && outcome.result === false && drainWait !== undefined
        && !settled && !signal?.aborted) {
        await drainWait;
      }
    };
    const ignoreCallError = () => {};
    try {
      try {
        // Append is a grpc-js client-streaming RPC: its generated stub takes
        // `(metadata, options, callback)`, streams request messages, and delivers the
        // single AppendResponse through the unary callback (there is no `data`/`end`).
        call = client.append(this.metadata(), {}, (error, response) => {
          if (error) {
            settleError(transportError(error, 'Flare append'));
          } else if (response === undefined || response === null) {
            settleError(new LlmError('Flare append ended without a response', 'STREAM_CLOSED'));
          } else {
            settleResponse(response);
          }
        });
      } catch (error) {
        throw transportError(error, 'Flare append');
      }
      call.on('error', onCallError);
      signal?.addEventListener('abort', onAbort, { once: true });
      if (signal?.aborted) onAbort();
      await writeFrame({ header });
      if (!settled && !signal?.aborted) {
        for await (const chunk of chunks) {
          if (settled || signal?.aborted) break;
          await writeFrame({ chunk });
        }
      }
      if (!settled && !signal?.aborted) call.end();
      return await done;
    } catch (error) {
      if (call !== undefined) {
        if (!settled) settleError(error);
        try { call.cancel(); } catch {}
      }
      throw error;
    } finally {
      signal?.removeEventListener('abort', onAbort);
      wakeDrainWaiters();
      if (call !== undefined) {
        call.removeListener('error', onCallError);
        // grpc-js may emit its cancellation error asynchronously after cancel();
        // keep a listener attached until the call is discarded.
        call.on('error', ignoreCallError);
      }
    }
  }

  /**
   * Start one turn on a new bidirectional stream. The stream stays open after
   * `TurnCompleted`, so the consumer must stop at the terminal event; this
   * generator cancels the RPC on exit. When the turn aborts or stops early
   * before a terminal server event (including a consumer-side loop-break throw),
   * it first sends `SessionClientEvent.cancel` (`{ cancel: {} }`) over the stream
   * and drains boundedly before forcing `call.cancel()`.
   */
  async *sessionTurn(start, signal) {
    if (signal?.aborted) throw new LlmError('Flare turn was aborted', 'ABORTED');
    const client = this.client ?? await this.ensureClient();
    if (signal?.aborted) throw new LlmError('Flare turn was aborted', 'ABORTED');
    const call = client.session(this.metadata());
    const queue = [];
    const waiters = [];
    let settled = false;
    let failure;
    let terminalEvent = false;
    let streamClosed = false;
    let finishSignalResolve;
    const finishSignal = new Promise((resolve) => { finishSignalResolve = resolve; });
    let cancelTurnPromise;
    /**
     * Send the proto `CancelTurn` event once, then close the request side and wait a
     * short bounded interval for the server to finish before forcing the RPC closed.
     * Guarded against ended/destroyed/errored streams and non-callback fake stubs.
     */
    const requestCancelTurn = () => {
      if (cancelTurnPromise !== undefined) return cancelTurnPromise;
      cancelTurnPromise = new Promise((resolve) => {
        const deadline = Date.now() + CANCEL_TURN_DRAIN_MS;
        const remaining = () => Math.max(0, deadline - Date.now());
        const afterWrite = () => {
          if (!streamClosed && call.writableEnded !== true && call.destroyed !== true
            && typeof call.end === 'function') {
            try { call.end(); } catch { /* stream already closing */ }
          }
          let finished = false;
          let timer;
          const finishDrain = () => {
            if (finished) return;
            finished = true;
            if (timer !== undefined) clearTimeout(timer);
            if (typeof call.removeListener === 'function') {
              call.removeListener('end', finishDrain);
              call.removeListener('error', finishDrain);
              call.removeListener('status', finishDrain);
            }
            resolve(undefined);
          };
          timer = setTimeout(finishDrain, remaining());
          if (typeof call.once === 'function') {
            call.once('end', finishDrain);
            call.once('error', finishDrain);
            call.once('status', finishDrain);
          }
          if (streamClosed) finishDrain();
        };
        try {
          if (streamClosed || call.writableEnded === true || call.destroyed === true
            || typeof call.write !== 'function') {
            afterWrite();
            return;
          }
          let writeDone = false;
          let writeTimer;
          const afterWriteOnce = () => {
            if (writeDone) return;
            writeDone = true;
            if (writeTimer !== undefined) clearTimeout(writeTimer);
            afterWrite();
          };
          writeTimer = setTimeout(afterWriteOnce, remaining());
          try {
            call.write({ cancel: {} }, afterWriteOnce);
          } catch {
            afterWriteOnce();
          }
        } catch {
          afterWrite();
        }
      }).then(() => {
        // Forced close fallback: releases an unresponsive stream and settles any
        // pending StartTurn write callback.
        try { call.cancel(); } catch {}
      });
      return cancelTurnPromise;
    };
    const offer = (event) => {
      if (settled) return;
      if (waiters.length > 0) waiters.shift().resolve({ value: event, done: false });
      else queue.push(event);
    };
    const finish = (error) => {
      if (settled) return;
      settled = true;
      if (error !== undefined) failure = error;
      finishSignalResolve?.(undefined);
      while (waiters.length > 0) waiters.shift().resolve({ done: true });
    };
    const onData = (event) => {
      if (event.completed || event.error) {
        terminalEvent = true;
        offer(event);
        finish();
      } else {
        offer(event);
      }
    };
    const onError = (error) => {
      streamClosed = true;
      if (!settled) finish(transportError(error, 'Flare session'));
    };
    const onEnd = () => {
      streamClosed = true;
      finish();
    };
    const onAbort = () => {
      if (settled) return;
      finish(new LlmError('Flare turn was aborted', 'ABORTED'));
      void requestCancelTurn();
    };
    call.on('data', onData);
    call.on('error', onError);
    call.on('end', onEnd);
    signal?.addEventListener('abort', onAbort, { once: true });
    const next = () => {
      if (queue.length > 0) return Promise.resolve({ value: queue.shift(), done: false });
      if (settled) return failure === undefined ? Promise.resolve({ done: true }) : Promise.reject(failure);
      return new Promise((resolve) => waiters.push({ resolve }));
    };
    try {
      const startWrite = new Promise((resolve, reject) => {
        call.write({ start }, (error) => {
          if (error) reject(transportError(error, 'Flare StartTurn'));
          else resolve(undefined);
        });
      });
      startWrite.catch(() => {});
      await Promise.race([
        startWrite,
        finishSignal.then(() => {
          if (failure !== undefined) throw failure;
        }),
      ]);
      while (true) {
        const item = await next();
        if (item.done) {
          if (failure !== undefined) throw failure;
          return;
        }
        const event = item.value;
        yield event;
        if (event.completed || event.error) return;
      }
    } finally {
      signal?.removeEventListener('abort', onAbort);
      call.removeListener('data', onData);
      call.removeListener('error', onError);
      call.removeListener('end', onEnd);
      // grpc-js emits its cancellation error asynchronously after cancel().
      // Keep a listener attached until the call is discarded so the terminal
      // error cannot become an uncaught EventEmitter 'error'.
      call.on('error', () => {});
      if (!terminalEvent) {
        await requestCancelTurn();
      } else {
        try { call.cancel(); } catch {}
      }
    }
  }

  close() {
    // A client that never made an RPC has no channel to close (the stub is built lazily).
    // `closed` also stops a channel construction still awaiting the proto parse from
    // creating one afterwards (startup audit M2).
    this.closed = true;
    this.client?.close?.();
    this.client = undefined;
  }
}
