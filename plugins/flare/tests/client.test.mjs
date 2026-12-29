import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter, getEventListeners } from 'node:events';
import { readFileSync } from 'node:fs';
import grpc from '@grpc/grpc-js';
import { FlareClient, MAX_GRPC_MESSAGE_BYTES } from '../src/client.js';
import { startContinuationServer } from './support/grpc-server.mjs';

/**
 * A fake grpc-js client-streaming Append call. The generated stub method is called with
 * `(metadata, options, callback)` (the same contract as `@grpc/grpc-js`), writes report
 * through their callback, and the single response arrives through the unary callback —
 * not through `data`/`end` events on the writable stream.
 */
class FakeAppendCall extends EventEmitter {
  constructor({
    writeError,
    emitError,
    autoWrite = true,
    backpressure = false,
    autoDrain = false,
    response,
    responseError,
    emptyResponse = false,
    emitCancelError = false,
  } = {}) {
    super();
    this.writeError = writeError;
    this.emitError = emitError;
    this.autoWrite = autoWrite;
    this.backpressure = backpressure;
    this.autoDrain = autoDrain;
    this.response = response;
    this.responseError = responseError;
    this.emptyResponse = emptyResponse;
    this.emitCancelError = emitCancelError;
    this.metadata = undefined;
    this.options = undefined;
    this.responseCallback = undefined;
    this.pending = [];
    this.writes = [];
    this.ended = false;
    this.cancelled = false;
    this.destroyed = false;
    this.closed = false;
    this.writableEnded = false;
  }

  write(payload, callback) {
    this.writes.push(payload);
    if (callback !== undefined) this.pending.push(callback);
    // The stream fails asynchronously: grpc-js reports the failure both on the call's
    // `'error'` event and through the write callback, which is exactly the window where
    // `append` has not reached `await done` yet.
    if (this.emitError !== undefined) {
      const error = this.emitError;
      this.emitError = undefined;
      setImmediate(() => this.emit('error', error));
    }
    if (this.autoWrite) {
      const error = this.writeError;
      setImmediate(() => this.settleWrites(error));
    }
    if (this.backpressure && this.autoDrain) {
      setImmediate(() => { this.emit('drain'); });
    }
    return !this.backpressure;
  }

  settleWrites(error) {
    const callbacks = this.pending;
    this.pending = [];
    for (const callback of callbacks) callback(error);
  }

  end() {
    this.ended = true;
    this.writableEnded = true;
    if (this.autoWrite) setImmediate(() => this.settleWrites(this.writeError));
    if (this.responseError !== undefined) {
      const error = this.responseError;
      setImmediate(() => this.respondError(error));
    } else if (this.response !== undefined) {
      const response = this.response;
      setImmediate(() => this.respond(response));
    } else if (this.emptyResponse) {
      setImmediate(() => this.respond(undefined));
    }
  }

  respond(response) {
    this.responseCallback?.(null, response);
  }

  respondError(error) {
    this.responseCallback?.(error);
  }

  cancel() {
    this.cancelled = true;
    const error = Object.assign(new Error('Cancelled'), { code: 1 });
    setImmediate(() => {
      this.settleWrites(error);
      if (this.emitCancelError) this.emit('error', error);
    });
  }
}

function fakeClient(callOptions = {}, call = new FakeAppendCall(callOptions)) {
  const calls = [];
  const client = new FlareClient({ baseURL: 'http://127.0.0.1:8001' });
  client.client = {
    append(metadata, options, callback) {
      calls.push({ metadata, options, callback });
      // Enforce the real grpc-js client-streaming contract: calling `append(metadata)`
      // must fail just like `makeClientStreamRequest` does.
      if (!(metadata instanceof grpc.Metadata)) throw new Error('Incorrect arguments passed');
      if (options === null || typeof options !== 'object' || typeof callback !== 'function') {
        throw new Error('Incorrect arguments passed');
      }
      call.metadata = metadata;
      call.options = options;
      call.responseCallback = callback;
      return call;
    },
    close() {},
  };
  return { client, call, calls };
}

/** Collect any unhandled rejection that surfaces while `body` runs. */
async function watchUnhandled(body) {
  const unhandled = [];
  const onUnhandled = (reason) => { unhandled.push(reason); };
  process.on('unhandledRejection', onUnhandled);
  try {
    const result = await body();
    // Node reports an unhandled rejection on a later turn of the event loop, so let both
    // the microtask queue and a timer pass before saying there was none.
    await new Promise(resolve => setImmediate(resolve));
    await new Promise(resolve => setTimeout(resolve, 20));
    return { result, unhandled };
  } finally {
    process.removeListener('unhandledRejection', onUnhandled);
  }
}

test('append rejects cleanly and never leaks an unhandled rejection when the write and stream both fail', async () => {
  const streamError = Object.assign(new Error('stream reset'), { code: 13 });
  const writeError = Object.assign(new Error('write failed'), { code: 13 });
  const { client, call, calls } = fakeClient({
    writeError,
    emitError: streamError,
    emitCancelError: true,
  });
  const chunks = (async function* () {
    yield { text: 'never reached', flush_prefill: true };
  })();

  // `done` rejects on the stream error while the header write is failing, before `append`
  // ever awaits it. Without a handler attached at creation that rejection is unhandled and
  // takes the host process down.
  const { result: rejection, unhandled } = await watchUnhandled(() =>
    client.append({ continuation_id: 'cont-1' }, chunks, new AbortController().signal)
      .then(() => undefined, error => error));

  assert.ok(rejection instanceof Error, 'append rejected');
  assert.match(rejection.message, /Flare append/);
  assert.deepEqual(unhandled, [], 'no rejection escaped append()');
  assert.equal(calls.length, 1);
  assert.ok(calls[0].metadata instanceof grpc.Metadata);
  assert.deepEqual(calls[0].options, {});
  assert.equal(call.writes.length, 1, 'only the header write was attempted');
  assert.equal(call.cancelled, true, 'the stream was cancelled on the failure path');
  assert.equal(call.ended, false);
});

test('append rejects with the translated unary error when the writes succeed and the stream fails', async () => {
  const streamError = Object.assign(new Error('stream reset'), { code: 13 });
  const { client, call } = fakeClient({ responseError: streamError });
  const chunks = (async function* () {
    yield { text: 'one', flush_prefill: false };
  })();

  const { result: rejection, unhandled } = await watchUnhandled(() =>
    client.append({ continuation_id: 'cont-2' }, chunks, new AbortController().signal)
      .then(() => undefined, error => error));

  assert.ok(rejection instanceof Error, 'append rejected');
  assert.match(rejection.message, /Flare append failed: stream reset/);
  assert.equal(rejection.code, 'TRANSPORT');
  assert.equal(call.writes.length, 2, 'header then one chunk were written');
  assert.equal(call.ended, true, 'the stream was closed after the chunks');
  assert.equal(call.cancelled, true, 'the stream was cancelled on the error path');
  assert.deepEqual(unhandled, [], 'no rejection escaped append()');
});

test('append aborts cleanly when the caller signal fires while a write is pending', async () => {
  const { client, call } = fakeClient({ autoWrite: false, emitCancelError: true });
  const controller = new AbortController();
  const chunks = (async function* () {
    yield { text: 'never reached', flush_prefill: true };
  })();

  const { result: rejection, unhandled } = await watchUnhandled(() => {
    const pending = client.append({ continuation_id: 'cont-3' }, chunks, controller.signal);
    // Abort while the header write is still in flight.
    assert.equal(getEventListeners(controller.signal, 'abort').length, 1);
    controller.abort();
    return pending.then(() => undefined, error => error);
  });

  assert.ok(rejection instanceof Error, 'append rejected');
  assert.match(rejection.message, /Flare append was aborted/);
  assert.equal(rejection.code, 'ABORTED');
  assert.deepEqual(unhandled, [], 'no rejection escaped append()');
  assert.equal(call.cancelled, true, 'the stream was cancelled by the abort');
  assert.equal(getEventListeners(controller.signal, 'abort').length, 0, 'abort listener removed in finally');
});

test('append rejects before opening the call when the caller signal is already aborted', async () => {
  const { client, calls } = fakeClient();
  const controller = new AbortController();
  controller.abort();
  const rejection = await client.append(
    { continuation_id: 'cont-pre-aborted' },
    (async function* () {})(),
    controller.signal,
  ).then(() => undefined, error => error);
  assert.ok(rejection instanceof Error);
  assert.match(rejection.message, /Flare append was aborted/);
  assert.equal(rejection.code, 'ABORTED');
  assert.equal(calls.length, 0, 'the grpc stub was never called');
});

test('append resolves the unary callback response when the stream ends normally', async () => {
  const response = {
    continuation: { continuation_id: 'cont-4' },
    prompt_tokens: '12',
    reused_tokens: '10',
  };
  const { client, call, calls } = fakeClient({ response });
  const chunks = (async function* () {
    yield { text: 'one', flush_prefill: true };
    yield { text: 'two', flush_prefill: false };
  })();
  const { result, unhandled } = await watchUnhandled(() =>
    client.append({ continuation_id: 'cont-4' }, chunks, new AbortController().signal)
      .then(value => value, error => error));

  assert.ok(result !== undefined && !(result instanceof Error), `expected a response, got ${String(result)}`);
  assert.deepEqual(result, response);
  assert.equal(calls.length, 1);
  assert.ok(calls[0].metadata instanceof grpc.Metadata);
  assert.deepEqual(calls[0].options, {});
  assert.deepEqual(call.writes, [
    { header: { continuation_id: 'cont-4' } },
    { chunk: { text: 'one', flush_prefill: true } },
    { chunk: { text: 'two', flush_prefill: false } },
  ]);
  assert.equal(call.ended, true);
  assert.equal(call.cancelled, false);
  assert.deepEqual(unhandled, [], 'no rejection escaped append()');
});

test('append rejects with STREAM_CLOSED when the unary callback carries no response', async () => {
  const { client } = fakeClient({ emptyResponse: true });
  const chunks = (async function* () {})();
  const rejection = await client.append({ continuation_id: 'cont-empty' }, chunks, new AbortController().signal)
    .then(() => undefined, error => error);
  assert.ok(rejection instanceof Error);
  assert.match(rejection.message, /Flare append ended without a response/);
  assert.equal(rejection.code, 'STREAM_CLOSED');
});

test('append waits for drain on write backpressure and resumes the remaining frames', async () => {
  const response = { continuation: { continuation_id: 'cont-backpressure' } };
  const { client, call } = fakeClient({ backpressure: true, autoDrain: true, response });
  const chunks = (async function* () {
    yield { text: 'one', flush_prefill: true };
    yield { text: 'two', flush_prefill: false };
  })();
  const { result, unhandled } = await watchUnhandled(() =>
    client.append({ continuation_id: 'cont-bp' }, chunks, new AbortController().signal)
      .then(value => value, error => error));
  assert.deepEqual(result, response);
  assert.equal(call.writes.length, 3, 'header and both chunks were written across drains');
  assert.equal(call.ended, true);
  assert.equal(call.listenerCount('drain'), 0, 'drain listener cleaned up');
  assert.deepEqual(unhandled, [], 'no rejection escaped append()');
});

test('append backpressure wait is released by error, close, finish or settlement without hanging', { timeout: 5000 }, async () => {
  for (const release of ['error', 'close', 'finish']) {
    const response = { continuation: { continuation_id: `cont-${release}` } };
    const { client, call } = fakeClient({ backpressure: true, response });
    const chunks = (async function* () {})();
    const pending = client.append({ continuation_id: `cont-${release}` }, chunks, new AbortController().signal);
    assert.equal(call.writes.length, 1, `${release}: header write returned backpressure`);
    setImmediate(() => {
      if (release === 'error') {
        call.emit('error', Object.assign(new Error('stream broke under backpressure'), { code: 13 }));
      } else {
        call.emit(release);
      }
    });
    const { result: settled, unhandled } = await watchUnhandled(() =>
      pending.then(value => value, error => error));
    assert.deepEqual(unhandled, [], `${release}: no rejection escaped append()`);
    assert.equal(call.listenerCount('drain'), 0, `${release}: drain listener cleaned up`);
    if (release === 'error') {
      assert.ok(settled instanceof Error, `${release}: rejected`);
      assert.match(settled.message, /Flare append failed/);
    } else {
      assert.deepEqual(settled, response, `${release}: released the drain wait and completed`);
    }
  }

  // A response settling the RPC while write backpressure is pending also releases it.
  const { client, call } = fakeClient({ backpressure: true });
  const pending = client.append({ continuation_id: 'cont-early-response' }, (async function* () {})(), new AbortController().signal);
  assert.equal(call.writes.length, 1);
  setImmediate(() => call.respondError(Object.assign(new Error('early failure'), { code: 13 })));
  const { result: rejection, unhandled } = await watchUnhandled(() =>
    pending.then(value => value, error => error));
  assert.ok(rejection instanceof Error);
  assert.match(rejection.message, /Flare append failed: early failure/);
  assert.deepEqual(unhandled, [], 'no rejection escaped append()');
  assert.equal(call.listenerCount('drain'), 0);
});

test('append cancels the call and rejects cleanly when the chunks iterator throws', async () => {
  const { client, call } = fakeClient({ emitCancelError: true });
  const controller = new AbortController();
  const chunks = (async function* () {
    yield { text: 'one', flush_prefill: true };
    throw new Error('chunk source failed');
  })();
  const { result: rejection, unhandled } = await watchUnhandled(() =>
    client.append({ continuation_id: 'cont-throw' }, chunks, controller.signal)
      .then(() => undefined, error => error));
  assert.ok(rejection instanceof Error);
  assert.match(rejection.message, /chunk source failed/);
  assert.equal(call.writes.length, 2, 'header and the first chunk were written before the throw');
  assert.equal(call.cancelled, true, 'the call was cancelled on the iterator failure');
  assert.equal(call.ended, false);
  assert.equal(getEventListeners(controller.signal, 'abort').length, 0);
  assert.deepEqual(unhandled, [], 'no rejection escaped append()');
});

test('real loopback gRPC Append streams header and chunks with Authorization and resolves AppendResponse', async () => {
  const frames = [];
  let authorization;
  const server = await startContinuationServer({
    append(call, callback) {
      authorization = call.metadata.get('authorization');
      call.on('data', (frame) => { frames.push(frame); });
      call.on('end', () => {
        callback(null, {
          continuation: {
            continuation_id: 'append-cont-real',
            parent_continuation_id: 'parent-cont',
            model_id: 'local-model',
          },
          prompt_tokens: 321,
          reused_tokens: 300,
          elapsed_ms: 11,
        });
      });
    },
  });
  const client = new FlareClient({ baseURL: server.url, apiKey: 'secret-append-token', timeoutMs: 5000 });
  try {
    const header = {
      parent_continuation_id: 'parent-cont',
      role: 'ROLE_TOOL',
      tool_call_id: 'call-1',
      tool_name: 'shell',
      is_error: false,
      tools: [],
      core_parameters: {},
      cache_salt: '',
      ephemeral_prefix_cache: true,
    };
    const chunks = (async function* () {
      yield { text: 'head-one', flush_prefill: true };
      yield { text: 'middle', flush_prefill: true };
      yield { text: '\n[exit code: 0]', flush_prefill: false };
    })();
    const response = await client.append(header, chunks, new AbortController().signal);

    assert.deepEqual(authorization, ['Bearer secret-append-token']);
    assert.equal(frames.length, 4, 'server received header plus three chunk frames');
    const receivedHeader = frames[0].header;
    assert.ok(receivedHeader, 'first frame is the AppendHeader');
    assert.equal(receivedHeader.parent_continuation_id, 'parent-cont');
    assert.equal(receivedHeader.role, 'ROLE_TOOL');
    assert.equal(receivedHeader.tool_call_id, 'call-1');
    assert.equal(receivedHeader.tool_name, 'shell');
    assert.equal(receivedHeader.is_error, false);
    assert.equal(receivedHeader.ephemeral_prefix_cache, true);
    assert.deepEqual(receivedHeader.cache_salt, '');
    assert.deepEqual(
      frames.slice(1).map(frame => ({ text: frame.chunk.text, flush_prefill: frame.chunk.flush_prefill })),
      [
        { text: 'head-one', flush_prefill: true },
        { text: 'middle', flush_prefill: true },
        { text: '\n[exit code: 0]', flush_prefill: false },
      ],
    );
    assert.equal(response.continuation.continuation_id, 'append-cont-real');
    assert.equal(response.continuation.parent_continuation_id, 'parent-cont');
    assert.equal(Number(response.prompt_tokens), 321);
    assert.equal(Number(response.reused_tokens), 300);
    assert.equal(Number(response.elapsed_ms), 11);
  } finally {
    client.close();
    await server.close();
  }
});

test('real loopback gRPC Append rejects a server status error on stream end', async () => {
  const frames = [];
  const server = await startContinuationServer({
    append(call, callback) {
      call.on('data', (frame) => { frames.push(frame); });
      call.on('end', () => {
        callback({ code: grpc.status.INVALID_ARGUMENT, details: 'bad append payload' });
      });
    },
  });
  const client = new FlareClient({ baseURL: server.url, timeoutMs: 5000 });
  try {
    const chunks = (async function* () {
      yield { text: 'one', flush_prefill: true };
      yield { text: 'two', flush_prefill: false };
    })();
    const { result: rejection, unhandled } = await watchUnhandled(() =>
      client.append({ parent_continuation_id: 'parent' }, chunks, new AbortController().signal)
        .then(() => undefined, error => error));
    assert.equal(frames.length, 3, 'server drained all request frames before failing');
    assert.ok(rejection instanceof Error, 'append rejected');
    assert.match(rejection.message, /Flare append failed: bad append payload/);
    assert.equal(rejection.code, 'TRANSPORT');
    assert.equal(rejection.cause?.code, grpc.status.INVALID_ARGUMENT);
    assert.deepEqual(unhandled, [], 'no rejection escaped append()');
  } finally {
    client.close();
    await server.close();
  }
});

test('real loopback gRPC Append rejects an early mid-stream server error without hanging', { timeout: 10_000 }, async () => {
  let headerSeen = false;
  const server = await startContinuationServer({
    append(call, callback) {
      call.on('error', () => {});
      call.on('data', (frame) => {
        if (frame.header && !headerSeen) {
          headerSeen = true;
          // Reply before the client finishes writing its chunk stream.
          callback({ code: grpc.status.FAILED_PRECONDITION, details: 'append rejected early' });
        }
      });
    },
  });
  const client = new FlareClient({ baseURL: server.url, timeoutMs: 5000 });
  try {
    let yielded = 0;
    const chunks = (async function* () {
      for (let index = 0; index < 100; index += 1) {
        await new Promise(resolve => { setTimeout(resolve, 20); });
        yielded += 1;
        yield { text: `chunk-${index}`, flush_prefill: true };
      }
      yield { text: 'tail', flush_prefill: false };
    })();
    const startedAt = Date.now();
    const { result: rejection, unhandled } = await watchUnhandled(() =>
      client.append({ parent_continuation_id: 'parent' }, chunks, new AbortController().signal)
        .then(() => undefined, error => error));
    const elapsed = Date.now() - startedAt;
    assert.equal(headerSeen, true, 'server saw the header before rejecting');
    assert.ok(rejection instanceof Error, 'append rejected');
    assert.match(rejection.message, /Flare append failed: append rejected early/);
    assert.equal(rejection.code, 'TRANSPORT');
    assert.equal(rejection.cause?.code, grpc.status.FAILED_PRECONDITION);
    assert.ok(yielded < 100, `client stopped writing early (yielded ${yielded} chunks)`);
    assert.ok(elapsed < 5000, `early failure rejected promptly (${elapsed}ms)`);
    assert.deepEqual(unhandled, [], 'no rejection escaped append()');
  } finally {
    client.close();
    await server.close();
  }
});

test('real loopback gRPC Append cancels cleanly on mid-stream AbortSignal', { timeout: 10_000 }, async () => {
  let firstFrameResolve;
  const firstFrame = new Promise((resolve) => { firstFrameResolve = resolve; });
  let cancelledByServer = false;
  const server = await startContinuationServer({
    append(call, callback) {
      call.on('error', () => {});
      call.on('data', () => { firstFrameResolve?.(); firstFrameResolve = undefined; });
      call.on('cancelled', () => {
        cancelledByServer = true;
        callback({ code: grpc.status.CANCELLED, details: 'client cancelled' });
      });
      call.on('end', () => callback(null, { continuation: { continuation_id: 'unused' } }));
    },
  });
  const client = new FlareClient({ baseURL: server.url, timeoutMs: 5000 });
  const controller = new AbortController();
  try {
    const chunks = (async function* () {
      yield { text: 'first', flush_prefill: true };
      while (!controller.signal.aborted) {
        await new Promise(resolve => { setTimeout(resolve, 10); });
        yield { text: 'tick', flush_prefill: true };
      }
      yield { text: 'tail', flush_prefill: false };
    })();
    const pending = client.append({ parent_continuation_id: 'parent' }, chunks, controller.signal);
    const deadline = Date.now() + 5000;
    let frameArrived = false;
    while (Date.now() < deadline && !controller.signal.aborted) {
      const arrived = await Promise.race([
        firstFrame.then(() => true),
        new Promise(resolve => { setTimeout(() => resolve(false), 20); }),
      ]);
      if (arrived) {
        frameArrived = true;
        break;
      }
    }
    assert.equal(frameArrived, true, 'server received the header while the client was still writing');
    assert.equal(getEventListeners(controller.signal, 'abort').length, 1);
    controller.abort();
    const { result: rejection, unhandled } = await watchUnhandled(() =>
      pending.then(() => undefined, error => error));
    assert.ok(rejection instanceof Error, 'append rejected');
    assert.match(rejection.message, /Flare append was aborted/);
    assert.equal(rejection.code, 'ABORTED');
    assert.equal(getEventListeners(controller.signal, 'abort').length, 0, 'abort listener removed');
    assert.deepEqual(unhandled, [], 'no rejection escaped append()');
    // grpc-js server cancellation is asynchronous; wait briefly so close() can finish.
    const closeDeadline = Date.now() + 1000;
    while (!cancelledByServer && Date.now() < closeDeadline) {
      await new Promise(resolve => { setTimeout(resolve, 10); });
    }
    assert.equal(cancelledByServer, true, 'the server observed the client cancellation');
  } finally {
    controller.abort();
    client.close();
    await server.close();
  }
});

test('the transport and proto parse are built on the first RPC, not at construction', async () => {
  const client = new FlareClient({ baseURL: 'http://127.0.0.1:8001' });
  assert.equal(client.client, undefined, 'no grpc stub until an RPC is made');
  // Building the stub lazily parses `continuations.proto` once; the same stub serves later calls.
  const stub = await client.ensureClient();
  assert.equal(typeof stub.getCapabilities, 'function');
  assert.equal(await client.ensureClient(), stub, 'the stub is built once and reused');
  client.close();
  assert.equal(client.client, undefined, 'close releases the stub');
  // Closing a client that never made a call is safe (no channel exists to close).
  const unused = new FlareClient({ baseURL: 'http://127.0.0.1:8001' });
  unused.close();
  assert.equal(unused.client, undefined);
});

test('a pre-assigned transport stand-in is used without building a stub', async () => {
  const stand = { getCapabilities() {}, close() {} };
  const client = new FlareClient({ baseURL: 'http://127.0.0.1:8001' });
  client.client = stand;
  assert.equal(await client.ensureClient(), stand);
});

// ---- channel construction coalescing and close-during-init (startup audit M2) ---- //

/** A FlareClient whose channel builder is counted instead of opening a real socket. */
function countingChannelClient() {
  const client = new FlareClient({ baseURL: 'http://127.0.0.1:8001' });
  const built = [];
  client.buildChannel = (service) => {
    const stub = {
      service,
      closed: false,
      getCapabilities() {},
      close() { stub.closed = true; },
    };
    built.push(stub);
    return stub;
  };
  return { client, built };
}

test('concurrent ensureClient calls share one channel instance (startup audit M2)', async () => {
  const { client, built } = countingChannelClient();
  const [first, second] = await Promise.all([client.ensureClient(), client.ensureClient()]);
  assert.equal(first, second, 'both concurrent callers got the exact same channel');
  assert.equal(built.length, 1, 'only one channel was constructed');
  assert.equal(client.client, first);
  // A later call reuses it without constructing anything.
  assert.equal(await client.ensureClient(), first);
  assert.equal(built.length, 1);
  client.close();
  assert.equal(first.closed, true, 'close releases the shared channel');
  assert.equal(client.client, undefined);
});

test('close() during the lazy proto load constructs and leaks zero channels (startup audit M2)', async () => {
  const { client, built } = countingChannelClient();
  const pending = client.ensureClient();
  // The channel construction is still awaiting the lazy proto parse here: closing now must
  // stop it from ever building a channel on the closed client.
  client.close();
  await assert.rejects(pending, /closed/i);
  assert.equal(built.length, 0, 'no channel was constructed after close()');
  assert.equal(client.client, undefined);
  // A closed client refuses later calls too rather than resurrecting a channel.
  await assert.rejects(client.ensureClient(), /closed/i);
  assert.equal(built.length, 0);
});

test('a failed channel construction clears the slot so the next call retries (startup audit M2)', async () => {
  const { client, built } = countingChannelClient();
  let attempts = 0;
  client.buildChannel = (service) => {
    attempts += 1;
    if (attempts === 1) throw new Error('channel construction failed');
    const stub = { service, close() {} };
    built.push(stub);
    return stub;
  };
  await assert.rejects(client.ensureClient(), /channel construction failed/);
  assert.equal(client.client, undefined);
  assert.equal(client.clientPromise, undefined, 'the failed construction cleared the slot');
  const stub = await client.ensureClient();
  assert.equal(stub, built[0], 'the retry built the channel');
  assert.equal(attempts, 2);
  client.close();
});

test('the proto loader is imported lazily, not at module load', () => {
  const source = readFileSync(new URL('../src/client.js', import.meta.url), 'utf8');
  assert.doesNotMatch(source, /^\s*import\s+protoLoader\s+from\s+['"]@grpc\/proto-loader['"]/m);
  assert.doesNotMatch(source, /^\s*import\s+.*\sfrom\s+['"]@grpc\/proto-loader['"]/m);
  assert.match(source, /await import\(['"]@grpc\/proto-loader['"]\)/);
});

test('FlareClient builds channels with 32 MiB gRPC send/receive message limits (M2)', () => {
  assert.equal(MAX_GRPC_MESSAGE_BYTES, 32 * 1024 * 1024);
  const created = [];
  class FakeService {
    constructor(target, credentials, options) {
      created.push({ target, credentials, options });
    }
  }
  const client = new FlareClient({ baseURL: 'http://127.0.0.1:8001' });
  client.buildChannel(FakeService);
  assert.equal(created.length, 1);
  assert.equal(created[0].target, '127.0.0.1:8001');
  assert.deepEqual(created[0].options, {
    'grpc.max_receive_message_length': MAX_GRPC_MESSAGE_BYTES,
    'grpc.max_send_message_length': MAX_GRPC_MESSAGE_BYTES,
  });

  // An explicit ceiling stays supported and reaches the channel constructor unchanged.
  const custom = new FlareClient({ baseURL: 'http://127.0.0.1:8001', maxMessageBytes: 5 * 1024 * 1024 });
  custom.buildChannel(FakeService);
  assert.deepEqual(created[1].options, {
    'grpc.max_receive_message_length': 5 * 1024 * 1024,
    'grpc.max_send_message_length': 5 * 1024 * 1024,
  });
});

test('a loopback gRPC response larger than the 4 MiB grpc-js default succeeds end-to-end (M2)', async () => {
  // Five served names of just over 1 MiB each: well past grpc-js's 4 MiB default receive
  // ceiling, and under the 32 MiB ceiling the client now configures.
  const servedNames = Array.from(
    { length: 5 },
    (_, index) => `model-${index}:${'x'.repeat((1024 * 1024) + 17)}`,
  );
  const payloadBytes = servedNames.reduce((sum, value) => sum + Buffer.byteLength(value, 'utf8'), 0);
  assert.ok(payloadBytes > 4 * 1024 * 1024, `payload must exceed the grpc-js 4 MiB default (got ${payloadBytes})`);

  const server = await startContinuationServer({
    getCapabilities(_call, callback) {
      callback(null, { model_id: 'flare/big', served_names: servedNames, max_model_len: 1_048_576 });
    },
  });
  const client = new FlareClient({ baseURL: server.url, timeoutMs: 5000 });
  const limited = new FlareClient({ baseURL: server.url, timeoutMs: 5000, maxMessageBytes: 4 * 1024 * 1024 });
  try {
    const capabilities = await client.getCapabilities();
    assert.equal(capabilities.model_id, 'flare/big');
    assert.equal(capabilities.served_names.length, 5);
    assert.equal(
      capabilities.served_names.reduce((sum, value) => sum + Buffer.byteLength(value, 'utf8'), 0),
      payloadBytes,
    );

    // The same server response really does trip grpc-js's 4 MiB default: proving the
    // channel option above is what lets the 5 MiB payload through.
    await assert.rejects(
      () => limited.getCapabilities(),
      (error) => error?.code === 'TRANSPORT' && error?.cause?.code === 8,
    );
  } finally {
    client.close();
    limited.close();
    await server.close();
  }
});

test('noAuth suppresses both a literal key and the apiKeyEnv environment fallback (H1)', () => {
  const previous = process.env.FLARE_API_KEY;
  process.env.FLARE_API_KEY = 'env-secret-token-12345';
  try {
    const normal = new FlareClient({ baseURL: 'http://127.0.0.1:8001', apiKeyEnv: 'FLARE_API_KEY' });
    assert.equal(normal.apiKey, 'env-secret-token-12345');
    assert.deepEqual(normal.metadata().get('authorization'), ['Bearer env-secret-token-12345']);

    const envShielded = new FlareClient({
      baseURL: 'http://127.0.0.1:8001',
      apiKeyEnv: 'FLARE_API_KEY',
      noAuth: true,
    });
    assert.equal(envShielded.apiKey, undefined);
    assert.deepEqual(envShielded.metadata().get('authorization'), []);

    const literalShielded = new FlareClient({
      baseURL: 'http://127.0.0.1:8001',
      apiKey: 'literal-secret-key',
      apiKeyEnv: 'FLARE_API_KEY',
      noAuth: true,
    });
    assert.equal(literalShielded.apiKey, undefined);
    assert.deepEqual(literalShielded.metadata().get('authorization'), []);
  } finally {
    if (previous === undefined) delete process.env.FLARE_API_KEY;
    else process.env.FLARE_API_KEY = previous;
  }
});

/** Fake bidirectional session stream used by the CancelTurn tests. */
class FakeSessionCall extends EventEmitter {
  constructor({ cancelWriteCallback = true, autoEndOnCancel = true } = {}) {
    super();
    this.cancelWriteCallback = cancelWriteCallback;
    this.autoEndOnCancel = autoEndOnCancel;
    this.writes = [];
    this.ended = false;
    this.cancelled = false;
    this.destroyed = false;
    this.writableEnded = false;
  }

  write(payload, callback) {
    this.writes.push(payload);
    if (payload?.start !== undefined) {
      setImmediate(() => { callback?.(null); });
      return true;
    }
    if (payload?.cancel !== undefined) {
      if (this.cancelWriteCallback) {
        setImmediate(() => {
          callback?.(null);
          if (this.autoEndOnCancel) this.end();
        });
      } else if (this.autoEndOnCancel) {
        setImmediate(() => { this.end(); });
      }
      return true;
    }
    setImmediate(() => { callback?.(null); });
    return true;
  }

  end() {
    if (this.writableEnded) return;
    this.writableEnded = true;
    this.ended = true;
    setImmediate(() => { this.emit('end'); });
  }

  cancel() {
    if (this.cancelled) return;
    this.cancelled = true;
    const error = Object.assign(new Error('Cancelled'), { code: 1 });
    setImmediate(() => { this.emit('error', error); });
  }
}

async function waitFor(predicate, timeoutMs = 1000) {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error('timed out waiting for condition');
    await new Promise(resolve => { setTimeout(resolve, 5); });
  }
}

test('sessionTurn sends CancelTurn when aborted while awaiting the server', async () => {
  const call = new FakeSessionCall();
  const client = new FlareClient({ baseURL: 'http://127.0.0.1:8001' });
  client.client = { session() { return call; }, close() {} };
  const controller = new AbortController();
  const turn = client.sessionTurn({ parent_continuation_id: 'cont-1' }, controller.signal);
  const pending = turn.next();
  await waitFor(() => call.writes.length === 1);
  controller.abort();
  const rejection = await pending.then(() => undefined, error => error);
  assert.ok(rejection instanceof Error);
  assert.equal(rejection.code, 'ABORTED');
  assert.deepEqual(call.writes, [
    { start: { parent_continuation_id: 'cont-1' } },
    { cancel: {} },
  ]);
  assert.equal(call.ended, true, 'the request side was half-closed after CancelTurn');
  assert.equal(call.cancelled, true, 'the RPC was forced closed after the bounded drain');
  assert.equal(getEventListeners(controller.signal, 'abort').length, 0);
});

test('sessionTurn sends CancelTurn when the consumer stops early (loop break)', async () => {
  const call = new FakeSessionCall();
  const client = new FlareClient({ baseURL: 'http://127.0.0.1:8001' });
  client.client = { session() { return call; }, close() {} };
  const turn = client.sessionTurn({ parent_continuation_id: 'cont-early' });
  setImmediate(() => { call.emit('data', { text_delta: { text: 'first' } }); });
  const first = await turn.next();
  assert.deepEqual(first.value, { text_delta: { text: 'first' } });
  await turn.return();
  assert.deepEqual(call.writes, [
    { start: { parent_continuation_id: 'cont-early' } },
    { cancel: {} },
  ]);
  assert.equal(call.ended, true);
  assert.equal(call.cancelled, true);
});

test('sessionTurn completes normally without sending CancelTurn after TurnCompleted', async () => {
  const call = new FakeSessionCall();
  const client = new FlareClient({ baseURL: 'http://127.0.0.1:8001' });
  client.client = { session() { return call; }, close() {} };
  const turn = client.sessionTurn({ parent_continuation_id: 'cont-done' });
  const completed = {
    completed: { continuation: { continuation_id: 'cont-2' }, finish_reason: 'stop' },
  };
  setImmediate(() => {
    call.emit('data', { text_delta: { text: 'answer' } });
    call.emit('data', completed);
  });
  const seen = [];
  for await (const event of turn) seen.push(event);
  assert.deepEqual(seen, [{ text_delta: { text: 'answer' } }, completed]);
  assert.equal(call.writes.some(payload => payload?.cancel !== undefined), false,
    'a normal completed turn must not send a CancelTurn frame');
  assert.equal(call.cancelled, true);
});

test('sessionTurn bounds the CancelTurn drain when the server never answers', { timeout: 5000 }, async () => {
  const call = new FakeSessionCall({ cancelWriteCallback: false, autoEndOnCancel: false });
  const client = new FlareClient({ baseURL: 'http://127.0.0.1:8001' });
  client.client = { session() { return call; }, close() {} };
  const turn = client.sessionTurn({ parent_continuation_id: 'cont-stuck' });
  setImmediate(() => { call.emit('data', { text_delta: { text: 'first' } }); });
  await turn.next();
  const started = Date.now();
  await turn.return();
  const elapsed = Date.now() - started;
  assert.ok(elapsed >= 30 && elapsed < 400, `bounded drain should finish near 50ms, took ${elapsed}ms`);
  assert.equal(call.writes.at(-1)?.cancel !== undefined, true);
  assert.equal(call.cancelled, true, 'unresponsive stream was force-cancelled after the deadline');
});

test('real loopback gRPC session sends CancelTurn on abort and early exit, not on completion', { timeout: 10_000 }, async () => {
  const frames = [];
  let mode = 'abort';
  let cancelSeen;
  const server = await startContinuationServer({
    session(call) {
      call.on('data', (event) => {
        frames.push(event);
        if (mode === 'abort' || mode === 'early') {
          if (mode === 'early' && event.start !== undefined) {
            call.write({ text_delta: { text: 'first' } });
          }
          if (event.cancel !== undefined) {
            cancelSeen?.resolve();
            call.end();
          }
          return;
        }
        if (event.start !== undefined) {
          call.write({ text_delta: { text: 'answer' } });
          call.write({
            completed: {
              continuation: { continuation_id: 'cont-loopback' },
              finish_reason: 'stop',
            },
          });
          call.end();
        }
      });
      call.on('error', () => {});
    },
  });
  const client = new FlareClient({ baseURL: server.url, timeoutMs: 5000 });
  try {
    // 1. Abort while the server is waiting for more input.
    cancelSeen = Promise.withResolvers();
    mode = 'abort';
    const controller = new AbortController();
    const aborted = client.sessionTurn({ parent_continuation_id: 'cont-abort' }, controller.signal).next();
    await waitFor(() => frames.some(frame => frame.start?.parent_continuation_id === 'cont-abort'));
    controller.abort();
    const rejection = await aborted.then(() => undefined, error => error);
    assert.equal(rejection?.code, 'ABORTED');
    await cancelSeen.promise;
    assert.ok(frames.some(frame => frame.cancel !== undefined && frame.start === undefined),
      'server observed a CancelTurn frame after abort');

    // 2. Consumer exits early (loop-break throw path).
    cancelSeen = Promise.withResolvers();
    mode = 'early';
    const turn = client.sessionTurn({ parent_continuation_id: 'cont-early' });
    const first = await turn.next();
    assert.equal(first.value.text_delta?.text, 'first');
    await turn.return();
    await cancelSeen.promise;
    assert.ok(frames.some(frame => frame.start?.parent_continuation_id === 'cont-early'));
    assert.ok(frames.filter(frame => frame.cancel !== undefined).length >= 2);

    // 3. Normal terminal completion: no CancelTurn frame.
    mode = 'complete';
    const beforeComplete = frames.length;
    const seen = [];
    for await (const event of client.sessionTurn({ parent_continuation_id: 'cont-normal' })) {
      seen.push(event);
    }
    assert.ok(seen.some(event => event.completed !== undefined));
    const normalFrames = frames.slice(beforeComplete);
    assert.ok(normalFrames.some(frame => frame.start?.parent_continuation_id === 'cont-normal'));
    assert.equal(normalFrames.some(frame => frame.cancel !== undefined), false,
      'normal completion must not send CancelTurn');
  } finally {
    client.close();
    await server.close();
  }
});
