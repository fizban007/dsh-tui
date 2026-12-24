/**
 * Resolve `@deepseek-ai/*` host packages from the running `dsh` process first, falling
 * back to a normal ESM import (used by in-repo `node --test` runs).
 *
 * When `dsh-tui` is installed globally on another machine, `plugins/flare/` lives inside
 * `dsh-tui`'s install directory and does not ship its own copies of `@deepseek-ai/*`
 * packages — and even if it did, a second copy of `@deepseek-ai/dsh-session-store` or
 * `@deepseek-ai/dsh-llm` would break class identity (`#appendRecord`, `instanceof`).
 * Resolving from `process.argv[1]` (the running `dsh` entrypoint) shares the exact module
 * instances the host already loaded.
 */
import { realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';

const cache = new Map();

/**
 * Import one host DSH package (`@deepseek-ai/...`), preferring the copy installed with
 * the running `dsh` binary.
 *
 * @param {string} specifier
 * @returns {Promise<any>}
 */
export async function importHostDsh(specifier) {
  if (cache.has(specifier)) return cache.get(specifier);
  const promise = (async () => {
    const entry = typeof process.argv?.[1] === 'string' && process.argv[1].length > 0
      ? process.argv[1]
      : undefined;
    if (entry !== undefined) {
      try {
        const require = createRequire(realpathSync(entry));
        const resolved = require.resolve(specifier);
        return await import(pathToFileURL(resolved).href);
      } catch {
        /* the host entrypoint does not resolve this specifier: fall back to bare import */
      }
    }
    return await import(specifier);
  })();
  cache.set(specifier, promise);
  try {
    return await promise;
  } catch (error) {
    cache.delete(specifier);
    throw error;
  }
}
