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
 * @param {(workspace: any, context: any, meta: { owners: Map<any, any>, lastJoiner: any }) => Promise<any>} options.apply apply one accepted worktree
 * @param {(workspaces: any[], context: any, meta: { owners: Map<any, any>, lastJoiner: any }) => Promise<any>} options.merge 3-way merge several
 * @param {(applied: any, context: any) => void} [options.onApplied] notified once per batch
 * @param {(outcome: { applied?: any, error?: any, missing: number }, context: any) => void} [options.onLateSettled]
 *   called when a batch settles with no awaiting caller (deadline, turn end, session
 *   dispose) — `missing` is how many expected siblings never reported
 * @param {number} [options.deadlineMs] bounded-completion window (tests shrink it)
 */
export function createModifyBatcher({ apply, merge, onApplied, onLateSettled, deadlineMs = MODIFY_BATCH_DEADLINE_MS } = {}) {
  const batches = new Map();
  /**
   * Keys whose batch already settled, each with the call ids it counted: a sibling
   * that reports again is ignored, and a straggler that never joined applies alone.
   */
  const settled = new Map();
  /** Apply/merge promises still running, by key — what {@link whenSettled} waits on. */
  const inflight = new Map();

  /** Apply one accepted worktree or merge several; `undefined` when none was accepted. */
  const settle = async (workspaces, context, lastJoiner, batch) => {
    if (workspaces.length === 0) return undefined;
    // `meta` tells the apply/merge who owns which worktree and which owner is
    // awaiting this result: only that sibling reports its own conflicts in its
    // tool result, everything else goes to the notice channel.
    const meta = { owners: batch.owners, lastJoiner };
    const applied = workspaces.length === 1
      ? await apply(workspaces[0], context, meta)
      : await merge(workspaces, context, meta);
    if (typeof onApplied === 'function') onApplied(applied, context);
    return applied;
  };

  const flush = (key, batch, late = false, lastJoiner = undefined) => {
    if (batch.flushed) return batch.done;
    batch.flushed = true;
    if (batch.timer !== undefined) {
      clearTimeout(batch.timer);
      batch.timer = undefined;
    }
    batches.delete(key);
    // A straggler's own one-sibling batch reuses the key: keep every id counted so far.
    const counted = settled.get(key);
    settled.set(key, counted === undefined ? batch.joined : new Set([...counted, ...batch.joined]));
    // Bounded memory: a long session settles many keys.
    if (settled.size > 256) settled.delete(settled.keys().next().value);
    const missing = Math.max(0, batch.pending);
    batch.done = (async () => {
      const { workspaces, context } = batch;
      try {
        return await settle(workspaces, context, lastJoiner, batch);
      } finally {
        // The batch owns every worktree handed to it (a worker that returned early
        // must not dispose its upper layer before the merge reads it): release them
        // once the apply/merge is over, whatever its outcome.
        await Promise.all(workspaces.map(workspace =>
          typeof workspace?.dispose === 'function' ? workspace.dispose().catch(() => {}) : undefined));
      }
    })();
    if (late && typeof onLateSettled === 'function') {
      // Nobody awaits this flush (deadline, turn end, session dispose), so the
      // outcome is reported instead of vanishing.
      batch.done.then(
        applied => { try { onLateSettled({ applied, missing }, batch.context ?? {}); } catch { /* a notice never interrupts */ } },
        error => { try { onLateSettled({ error, missing }, batch.context ?? {}); } catch { /* a notice never interrupts */ } },
      );
    }
    // A late flush has no caller to surface a failure to.
    batch.done.catch(() => {});
    const tracked = batch.done.then(() => {}, () => {});
    inflight.set(key, tracked);
    void tracked.then(() => { if (inflight.get(key) === tracked) inflight.delete(key); });
    return batch.done;
  };

  /** The batch for `key`, armed with the number of modify calls dispatched in the turn. */
  const ensure = (key, expected, context) => {
    let batch = batches.get(key);
    if (batch === undefined) {
      batch = {
        pending: Math.max(1, Number(expected) || 1),
        workspaces: [],
        /** worktree -> owner ({ callId, task }) for the siblings that reported one. */
        owners: new Map(),
        /** Call ids already counted, so a sibling is never counted twice. */
        joined: new Set(),
        context,
        timer: undefined,
        flushed: false,
        done: undefined,
      };
      batches.set(key, batch);
      batch.timer = setTimeout(() => { void flush(key, batch, true); }, deadlineMs);
      if (typeof batch.timer?.unref === 'function') batch.timer.unref();
    }
    return batch;
  };

  /**
   * Count the modify calls of a turn at *dispatch* time, so the batch (and its
   * deadline) exists before any sibling reports. A sibling DSH refuses to dispatch,
   * or a turn cancelled before dispatch, then no longer starts the clock late — the
   * turn-end flush settles what was accepted.
   */
  const arm = ({ key, expected, context = {} }) => {
    ensure(key, expected, context);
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
   * @param {{ callId?: string, task?: string }} [join.owner] the reporting sibling, so
   *   merge conflicts can be attributed to the worker whose change caused them
   * @param {string} [join.callId] the sibling's tool call id: a second join for the
   *   same call (its `tool/result` after the worker already reported) is a no-op
   * @returns {Promise<any>} resolves immediately for every joiner except the last
   */
  const join = ({ key, expected, workspace, success = true, context = {}, owner, callId = owner?.callId }) => {
    const id = typeof callId === 'string' && callId.length > 0 ? callId : undefined;
    if (id !== undefined && (batches.get(key)?.joined.has(id) || settled.get(key)?.has(id))) {
      return Promise.resolve(undefined);
    }
    // A sibling that reports after the batch already settled (turn end, dispose) has
    // nothing left to wait for: its worktree is applied on its own, reported as late.
    const straggler = settled.has(key) && !batches.has(key);
    const batch = ensure(key, straggler ? 1 : expected, context);
    if (id !== undefined) batch.joined.add(id);
    if (success && workspace !== undefined) {
      batch.workspaces.push(workspace);
      if (owner !== undefined && owner !== null) batch.owners.set(workspace, owner);
    }
    batch.pending -= 1;
    if (batch.pending > 0) return Promise.resolve(undefined);
    // `owner` is the awaiting caller: it receives the merge result (and so its own
    // conflicts). A late flush has nobody awaiting it.
    return flush(key, batch, straggler, owner);
  };

  /** Batches still waiting for siblings (diagnostics/tests). */
  const pending = () => batches.size;

  /**
   * Flush the batches whose key starts with `prefix` (all of them when omitted):
   * a turn ended or a session went away, so accepted worktrees must not be
   * stranded waiting for a sibling that will never report. Each flush has no
   * awaiting caller and is reported through `onLateSettled`.
   */
  const flushPrefix = (prefix) => {
    for (const [key, batch] of [...batches]) {
      if (prefix !== undefined && !key.startsWith(prefix)) continue;
      void flush(key, batch, true);
    }
  };

  /**
   * Resolves once every apply/merge already started for keys under `prefix` has
   * finished (never rejects). The next model request awaits this, so the model
   * never reads the repository while a batch it was told about is still landing.
   */
  const whenSettled = async (prefix) => {
    const running = [...inflight].filter(([key]) => prefix === undefined || key.startsWith(prefix));
    await Promise.all(running.map(([, done]) => done));
  };

  return { arm, join, pending, flushPrefix, whenSettled, dispose: flushPrefix };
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
 * @param {{ batcher: ReturnType<typeof createModifyBatcher>, key: string, expected: number, context?: object, owner?: { callId?: string, task?: string } }} options
 */
export function createModifyJoin({ batcher, key, expected, context = {}, owner }) {
  let joined = false;
  return (workspace, success = true) => {
    if (joined) return Promise.resolve(undefined);
    joined = true;
    return batcher.join({ key, expected, workspace, success, context, owner });
  };
}
