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
    const call = client.append(this.metadata());
    let response;
    let failure;
    const done = new Promise((resolve, reject) => {
      const onAbort = () => {
        if (failure !== undefined) return;
        failure = new LlmError('Flare append was aborted', 'ABORTED');
        try { call.cancel(); } catch {}
        reject(failure);
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      call.on('data', (value) => { response = value; });
      call.on('error', (error) => {
        signal?.removeEventListener('abort', onAbort);
        reject(transportError(error, 'Flare append'));
      });
      call.on('end', () => {
        signal?.removeEventListener('abort', onAbort);
        if (response === undefined) reject(new LlmError('Flare append ended without a response', 'STREAM_CLOSED'));
        else resolve(response);
      });
    });
    // `done` rejects on a stream `error` or an abort, and either can happen while the
    // header or a chunk is still being written — before any `await done` is reached. A
    // rejection nobody is awaiting yet would surface as an unhandled rejection and take
    // the whole host process down, so a no-op handler is attached the moment the promise
    // exists. `await done` below still rethrows the exact error when it gets there.
    done.catch(() => {});
    // Keep an error listener attached after settlement/cancel.
    call.on('error', () => {});
    try {
      await new Promise((resolve, reject) => {
        call.write({ header }, (error) => {
          if (error) reject(transportError(error, 'Flare append'));
          else resolve(undefined);
        });
      });
      for await (const chunk of chunks) {
        if (failure !== undefined) break;
        await new Promise((resolve, reject) => {
          call.write({ chunk }, (error) => {
            if (error) reject(transportError(error, 'Flare append'));
            else resolve(undefined);
          });
        });
      }
      call.end();
      return await done;
    } catch (error) {
      try { call.cancel(); } catch {}
      throw error;
    }
  }

  /**
   * Start one turn on a new bidirectional stream. The stream stays open after
   * `TurnCompleted`, so the consumer must stop at the terminal event; this
   * generator cancels the RPC on exit.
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
    const offer = (event) => {
      if (settled) return;
      if (waiters.length > 0) waiters.shift().resolve({ value: event, done: false });
      else queue.push(event);
    };
    const finish = (error) => {
      if (settled) return;
      settled = true;
      if (error !== undefined) failure = error;
      while (waiters.length > 0) waiters.shift().resolve({ done: true });
    };
    const onData = (event) => {
      if (event.completed || event.error) {
        offer(event);
        finish();
      } else {
        offer(event);
      }
    };
    const onError = (error) => {
      if (!settled) finish(transportError(error, 'Flare session'));
    };
    const onEnd = () => finish();
    const onAbort = () => {
      if (settled) return;
      finish(new LlmError('Flare turn was aborted', 'ABORTED'));
      try { call.cancel(); } catch {}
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
      await new Promise((resolve, reject) => {
        call.write({ start }, (error) => {
          if (error) reject(transportError(error, 'Flare StartTurn'));
          else resolve(undefined);
        });
      });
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
      try { call.cancel(); } catch {}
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
