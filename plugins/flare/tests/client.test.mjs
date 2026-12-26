import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { FlareClient } from '../src/client.js';

/**
 * A fake bidirectional Append stream: an EventEmitter with the write/end/cancel surface
 * `append` uses. Like grpc-js, a pending write reports failure through its callback —
 * including when the stream is cancelled underneath it.
 */
class FakeAppendCall extends EventEmitter {
  constructor({ writeError, emitError, autoWrite = true, autoEnd = false } = {}) {
    super();
    this.writeError = writeError;
    this.emitError = emitError;
    this.autoWrite = autoWrite;
    this.autoEnd = autoEnd;
    this.pending = [];
    this.writes = [];
    this.ended = false;
    this.cancelled = false;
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
    return false;
  }

  settleWrites(error) {
    const callbacks = this.pending;
    this.pending = [];
    for (const callback of callbacks) callback(error);
  }

  end() {
    this.ended = true;
    if (this.autoEnd) setImmediate(() => this.emit('end'));
  }

  cancel() {
    this.cancelled = true;
    const error = Object.assign(new Error('Cancelled'), { code: 1 });
    setImmediate(() => this.settleWrites(error));
  }
}

function fakeClient(call) {
  const client = new FlareClient({ baseURL: 'http://127.0.0.1:8001' });
  client.client = { append: () => call, close: () => {} };
  return client;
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
  const call = new FakeAppendCall({ writeError, emitError: streamError });
  const client = fakeClient(call);
  const chunks = (async function* () {
    yield { delta: 'never reached' };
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
  assert.equal(call.writes.length, 1, 'only the header write was attempted');
  assert.equal(call.cancelled, true, 'the stream was cancelled on the failure path');
  assert.equal(call.ended, false);
});

test('append still rejects with the stream error when the writes succeed and the stream fails', async () => {
  const streamError = Object.assign(new Error('stream reset'), { code: 13 });
  const call = new FakeAppendCall({ emitError: streamError });
  const client = fakeClient(call);
  const chunks = (async function* () {
    yield { delta: 'one' };
  })();

  const { result: rejection, unhandled } = await watchUnhandled(() =>
    client.append({ continuation_id: 'cont-2' }, chunks, new AbortController().signal)
      .then(() => undefined, error => error));

  assert.ok(rejection instanceof Error, 'append rejected');
  assert.match(rejection.message, /Flare append/);
  assert.equal(call.writes.length, 2, 'header then one chunk were written');
  assert.equal(call.ended, true, 'the stream was closed after the chunks');
  assert.equal(call.cancelled, true, 'the stream was cancelled on the error path');
  assert.deepEqual(unhandled, [], 'no rejection escaped append()');
});

test('append aborts cleanly when the caller signal fires while a write is pending', async () => {
  const call = new FakeAppendCall({ autoWrite: false });
  const client = fakeClient(call);
  const controller = new AbortController();
  const chunks = (async function* () {
    yield { delta: 'never reached' };
  })();

  const { result: rejection, unhandled } = await watchUnhandled(() => {
    const pending = client.append({ continuation_id: 'cont-3' }, chunks, controller.signal);
    // Abort while the header write is still in flight.
    controller.abort();
    return pending.then(() => undefined, error => error);
  });

  assert.ok(rejection instanceof Error, 'append rejected');
  assert.match(rejection.message, /aborted|Cancelled/i);
  assert.deepEqual(unhandled, [], 'no rejection escaped append()');
  assert.equal(call.cancelled, true, 'the stream was cancelled by the abort');
});

test('append resolves the response when the stream ends normally', async () => {
  const call = new FakeAppendCall({ autoEnd: true });
  call.on('data', () => {});
  const client = fakeClient(call);
  // Emit the single AppendResponse before the stream ends.
  const originalWrite = call.write.bind(call);
  call.write = (payload, callback) => {
    const result = originalWrite(payload, callback);
    setImmediate(() => call.emit('data', { continuation_id: 'cont-4', finish_reason: 'stop' }));
    return result;
  };
  const chunks = (async function* () {
    yield { delta: 'one' };
  })();
  const { result, unhandled } = await watchUnhandled(() =>
    client.append({ continuation_id: 'cont-4' }, chunks, new AbortController().signal)
      .then(value => value, error => error));

  assert.ok(result !== undefined && !(result instanceof Error), `expected a response, got ${String(result)}`);
  assert.equal(result.continuation_id, 'cont-4');
  assert.deepEqual(unhandled, [], 'no rejection escaped append()');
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
