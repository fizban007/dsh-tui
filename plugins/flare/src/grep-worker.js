/**
 * The line-matching half of the Flare worker `grep` tool: a `worker_threads` worker that tests
 * a batch of file lines against one compiled regular expression.
 *
 * Matching runs here rather than on the workspace thread so a catastrophic pattern — a
 * nested quantifier such as `(a+)+$` over a long run of `a` — can never freeze the host's
 * event loop. The parent owns the deadline and the caller's `AbortSignal`, and calls
 * `worker.terminate()` when either fires, which kills a running `RegExp.test` immediately.
 *
 * Protocol (plain structured messages, no shared memory):
 *   in:  { id: number, source: string, flags: string, lines: string[] }
 *   out: { id: number, matches: number[] }   // indices into `lines`
 *   out: { id: number, error: string }       // the pattern did not compile in the worker
 *
 * `g` and `y` are stripped from the flags: they make `RegExp.test` stateful (`lastIndex`),
 * which would silently skip lines when one compiled object tests a whole batch. The parent
 * never sets them (`compileGrepPattern` lifts only `i`, `m` and `s`).
 */
import { parentPort } from 'node:worker_threads';

if (parentPort !== null) {
  /** @type {RegExp | undefined} */
  let regex;
  let compiledSource;
  let compiledFlags;

  parentPort.on('message', (message) => {
    if (message === null || typeof message !== 'object') return;
    const id = message.id;
    const source = typeof message.source === 'string' ? message.source : '';
    const flags = typeof message.flags === 'string' ? message.flags.replace(/[gy]/g, '') : '';
    const lines = Array.isArray(message.lines) ? message.lines : [];
    try {
      if (regex === undefined || source !== compiledSource || flags !== compiledFlags) {
        regex = new RegExp(source, flags);
        compiledSource = source;
        compiledFlags = flags;
      }
    } catch (error) {
      parentPort.postMessage({ id, error: error instanceof Error ? error.message : String(error) });
      return;
    }
    const matches = [];
    for (let index = 0; index < lines.length; index += 1) {
      const line = lines[index];
      if (typeof line === 'string' && regex.test(line)) matches.push(index);
    }
    parentPort.postMessage({ id, matches });
  });
}
