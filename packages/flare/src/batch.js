/**
 * Coordination for parallel `modify` workers dispatched in one turn.
 *
 * Every modify worker in a turn joins the same batch key. Their outputs are
 * combined once — one accepted worktree is applied, several are 3-way merged —
 * and the batch settles when the last expected sibling joins, or at a deadline
 * if a sibling never arrives (cancelled, rejected, or failed before it could
 * report).
 *
 * Only the last joiner waits for the apply/merge: earlier joiners return as soon
 * as their own result is known. A batch therefore never holds a scheduler slot
 * waiting for a sibling that has not been scheduled yet — which is what deadlocked
 * whenever the tool-call concurrency budget was smaller than the number of
 * `modify` calls in the turn.
 */

/** How long a batch waits for expected siblings that have not joined yet. */
export const MODIFY_BATCH_DEADLINE_MS = 30_000;

/**
 * @param {object} options
 * @param {(workspace: any, context: any) => Promise<any>} options.apply apply one accepted worktree
 * @param {(workspaces: any[], context: any) => Promise<any>} options.merge 3-way merge several
 * @param {(applied: any, context: any) => void} [options.onApplied] notified once per batch
 * @param {number} [options.deadlineMs] bounded-completion window (tests shrink it)
 */
export function createModifyBatcher({ apply, merge, onApplied, deadlineMs = MODIFY_BATCH_DEADLINE_MS } = {}) {
  const batches = new Map();

  const flush = (key, batch) => {
    if (batch.flushed) return batch.done;
    batch.flushed = true;
    if (batch.timer !== undefined) {
      clearTimeout(batch.timer);
      batch.timer = undefined;
    }
    batches.delete(key);
    batch.done = (async () => {
      const { workspaces, context } = batch;
      if (workspaces.length === 0) return undefined;
      const applied = workspaces.length === 1
        ? await apply(workspaces[0], context)
        : await merge(workspaces, context);
      if (typeof onApplied === 'function') onApplied(applied, context);
      return applied;
    })();
    // A deadline flush has no caller to surface a failure to.
    batch.done.catch(() => {});
    return batch.done;
  };

  /**
   * Count one dispatched modify worker toward its batch.
   *
   * @param {object} join
   * @param {string} join.key batch identity (session + trunk continuation)
   * @param {number} join.expected `modify` calls dispatched in the turn
   * @param {any} [join.workspace] the worker's accepted worktree (`undefined` when it failed)
   * @param {boolean} [join.success] whether the worker's worktree is part of the batch
   * @param {object} [join.context] `{ repoRoot, sessionId }` for the apply/merge
   * @returns {Promise<any>} resolves immediately for every joiner except the last
   */
  const join = ({ key, expected, workspace, success = true, context = {} }) => {
    let batch = batches.get(key);
    if (batch === undefined) {
      batch = {
        pending: Math.max(1, Number(expected) || 1),
        workspaces: [],
        context,
        timer: undefined,
        flushed: false,
        done: undefined,
      };
      batches.set(key, batch);
      batch.timer = setTimeout(() => { void flush(key, batch); }, deadlineMs);
      if (typeof batch.timer?.unref === 'function') batch.timer.unref();
    }
    if (success && workspace !== undefined) batch.workspaces.push(workspace);
    batch.pending -= 1;
    if (batch.pending > 0) return Promise.resolve(undefined);
    return flush(key, batch);
  };

  /** Batches still waiting for siblings (diagnostics/tests). */
  const pending = () => batches.size;

  /**
   * Flush the batches whose key starts with `prefix` (all of them when omitted),
   * so a session that goes away does not strand accepted worktrees.
   */
  const dispose = (prefix) => {
    for (const [key, batch] of [...batches]) {
      if (prefix !== undefined && !key.startsWith(prefix)) continue;
      void flush(key, batch);
    }
  };

  return { join, pending, dispose };
}

/**
 * A once-only handle for one dispatched `modify` worker.
 *
 * Every dispatched worker has to be counted exactly once, but a worker can report
 * more than once (a worker whose `onModifyResult` throws joins again from its
 * error path) and a sibling can die before it ever reports. The returned
 * function counts the first call toward the batch and ignores the rest, so
 * callers can call it unconditionally on every exit path.
 *
 * @param {{ batcher: ReturnType<typeof createModifyBatcher>, key: string, expected: number, context?: object }} options
 */
export function createModifyJoin({ batcher, key, expected, context = {} }) {
  let joined = false;
  return (workspace, success = true) => {
    if (joined) return Promise.resolve(undefined);
    joined = true;
    return batcher.join({ key, expected, workspace, success, context });
  };
}
