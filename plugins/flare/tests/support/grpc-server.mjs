/**
 * Minimal loopback `flare.continuations.v1.ContinuationService` gRPC server for plugin tests.
 *
 * Loads the same vendored proto as `plugins/flare/src/client.js` and binds one insecure
 * server on `127.0.0.1:0`, so tests can exercise real grpc-js channels, message-size
 * limits, and metadata/auth headers instead of only fakes.
 */
import grpc from '@grpc/grpc-js';
import protoLoader from '@grpc/proto-loader';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const PROTO_PATH = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
  '..',
  'proto',
  'continuations.proto',
);

let cachedService;

/** The generated `ContinuationService` definition for the vendored proto. */
export function continuationService() {
  if (cachedService === undefined) {
    const definition = protoLoader.loadSync(PROTO_PATH, {
      keepCase: true,
      longs: String,
      enums: String,
      defaults: true,
      oneofs: true,
    });
    const loaded = grpc.loadPackageDefinition(definition);
    cachedService = loaded.flare.continuations.v1.ContinuationService;
  }
  return cachedService;
}

/**
 * Start one loopback gRPC server exposing the method handlers in `handlers`.
 * @param {Record<string, Function>} handlers grpc-js implementation object (e.g. `{ getCapabilities }`).
 * @returns {Promise<{ url: string, port: number, server: grpc.Server, close: () => Promise<void> }>}
 */
export async function startContinuationServer(handlers) {
  const server = new grpc.Server();
  server.addService(continuationService().service, handlers);
  const port = await new Promise((resolve, reject) => {
    server.bindAsync('127.0.0.1:0', grpc.ServerCredentials.createInsecure(), (error, boundPort) => {
      if (error !== null && error !== undefined) reject(error);
      else resolve(boundPort);
    });
  });
  return {
    url: `http://127.0.0.1:${port}`,
    port,
    server,
    async close() {
      await new Promise((resolve) => { server.tryShutdown(() => resolve(undefined)); });
    },
  };
}
