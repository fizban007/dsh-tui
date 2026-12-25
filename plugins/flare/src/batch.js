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
 *
 * The deadline is a backstop for a sibling that never reports, never a runtime
 * budget for the batch: it only runs while NO dispatched sibling is executing.
 * Real `modify` workers routinely run for minutes, so a timer armed while they
 * run would fire under them, flush an empty batch, and let each late worker
 * apply its own worktree outside the 3-way merge — clobbering the others.
 */

/** How long a batch waits for expected siblings that have not joined yet. */
export const MODIFY_BATCH_DEADLINE_MS = 30_000;

/**
 * @param {object} options
 * @param {(workspace: any, context: any, meta: { owners: Map<any, any>, lastJoiner: any, baseSnapshot?: { bytes: Map<string, Buffer|undefined>, modes: Map<string, number|undefined> } }) => Promise<any>} options.apply apply one accepted worktree (capturing `meta.baseSnapshot` before it writes)
 * @param {(workspaces: any[], context: any, meta: { owners: Map<any, any>, lastJoiner: any, baseSnapshot?: { bytes: Map<string, Buffer|undefined>, modes: Map<string, number|undefined> } }) => Promise<any>} options.merge 3-way merge several
 * @param {(applied: any, context: any) => void} [options.onApplied] notified once per batch
 * @param {(outcome: { applied?: any, error?: any, missing: number }, context: any) => void} [options.onLateSettled]
 *   called when a batch settles with no awaiting caller (deadline, turn end, session
 *   dispose) — `missing` is how many expected siblings never reported
 * @param {number} [options.deadlineMs] bounded-completion window (tests shrink it)
 */
export function createModifyBatcher({ apply, merge, onApplied, onLateSettled, deadlineMs = MODIFY_BATCH_DEADLINE_MS } = /** @type {any} */ ({})) {
  const batches = new Map();
  /**
   * Keys whose batch already settled, each with the call ids it counted and how
   * many siblings it expected: a sibling that reports again is ignored, and a
   * straggler that never joined is merged (never applied raw) when its batch was
   * a parallel one — so it cannot bypass the 3-way merge and clobber the files
   * and `.git/` of the siblings that already landed.
   */
  const settled = new Map();
  /** Apply/merge promises still running, by key — what {@link whenSettled} waits on. */
  const inflight = new Map();

  /** Apply one accepted worktree or merge several; `undefined` when none was accepted. */
  const settle = async (workspaces, context, lastJoiner, batch, forceMerge = false, baseSnapshot = undefined) => {
    if (workspaces.length === 0) return undefined;
    // `meta` tells the apply/merge who owns which worktree and which owner is
    // awaiting this result: only that sibling reports its own conflicts in its
    // tool result, everything else goes to the notice channel. `baseSnapshot` is
    // the pre-batch bytes/modes of a parallel batch, so a merge that runs after an
    // earlier sibling landed still knows the state everyone started from.
    const meta = {
      owners: batch.owners,
      lastJoiner,
      ...(baseSnapshot === undefined ? {} : { baseSnapshot }),
    };
    const applied = forceMerge || workspaces.length !== 1
      ? await merge(workspaces, context, meta)
      : await apply(workspaces[0], context, meta);
    if (typeof onApplied === 'function') onApplied(applied, context);
    return applied;
  };

  /**
   * The deadline only runs while nothing is executing: a batch whose dispatched
   * siblings are still running (or that is waiting for a scheduler slot to free)
   * must never time out, so the timer is cleared the moment a sibling starts and
   * armed again only once every known sibling has reported and the batch is still
   * waiting on one that never arrived.
   */
  const syncTimer = (key, batch) => {
    if (batch.flushed) return;
    if (batch.pending > 0 && batch.active.size === 0) {
      if (batch.timer !== undefined) return;
      batch.timer = setTimeout(() => {
        batch.timer = undefined;
        void flush(key, batch, true);
      }, deadlineMs);
      if (typeof batch.timer?.unref === 'function') batch.timer.unref();
      return;
    }
    if (batch.timer !== undefined) {
      clearTimeout(batch.timer);
      batch.timer = undefined;
    }
  };

  const flush = (key, batch, late = false, lastJoiner = undefined) => {
    if (batch.flushed) return batch.done;
    batch.flushed = true;
    if (batch.timer !== undefined) {
      clearTimeout(batch.timer);
      batch.timer = undefined;
    }
    batches.delete(key);
    // A straggler's own one-sibling batch reuses the key: keep every id counted
    // so far, and the expected count of the parallel batch it arrived late for.
    const counted = settled.get(key);
    const expectedCount = Math.max(counted?.expected ?? 1, batch.expected);
    // A parallel batch (or a straggler of one) needs the pre-batch bytes and modes:
    // its first flush may land only one sibling, after which the live repository no
    // longer holds the state the remaining sibling edited from. The snapshot is
    // created once and reused by every later flush of this key.
    const baseSnapshot = counted?.baseSnapshot
      ?? (expectedCount > 1 || batch.forceMerge === true ? { bytes: new Map(), modes: new Map() } : undefined);
    settled.set(key, {
      joined: counted === undefined ? batch.joined : new Set([...counted.joined, ...batch.joined]),
      expected: expectedCount,
      ...(baseSnapshot === undefined ? {} : { baseSnapshot }),
    });
    // Bounded memory: a long session settles many keys.
    if (settled.size > 256) settled.delete(settled.keys().next().value);
    const missing = Math.max(0, batch.pending);
    batch.done = (async () => {
      const { workspaces, context } = batch;
      try {
        return await settle(workspaces, context, lastJoiner, batch, batch.forceMerge === true, baseSnapshot);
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

  /** The batch for `key`, counted with the number of modify calls dispatched in the turn. */
  const ensure = (key, expected, context) => {
    let batch = batches.get(key);
    if (batch === undefined) {
      const count = Math.max(1, Number(expected) || 1);
      batch = {
        expected: count,
        pending: count,
        workspaces: [],
        /** worktree -> owner ({ callId, task }) for the siblings that reported one. */
        owners: new Map(),
        /** Call ids already counted, so a sibling is never counted twice. */
        joined: new Set(),
        /** Call ids of siblings dispatched and still executing: they pause the deadline. */
        active: new Set(),
        context,
        timer: undefined,
        flushed: false,
        /** A straggler of a parallel batch merges alone instead of applying raw. */
        forceMerge: false,
        done: undefined,
      };
      batches.set(key, batch);
    }
    return batch;
  };

  /**
   * Count the modify calls of a turn at *dispatch* time, so the batch (and its
   * deadline) exists before any sibling reports. A sibling DSH refuses to dispatch,
   * or a turn cancelled before dispatch, then no longer starts the clock late — the
   * turn-end flush settles what was accepted.
   *
   * @param {object} armOptions
   * @param {string} armOptions.key batch identity (session + trunk continuation)
   * @param {number} armOptions.expected `modify` calls dispatched in the turn
   * @param {object} [armOptions.context]
   * @param {string} [armOptions.callId] the dispatched sibling's tool call id: while
   *   it is known to be executing the batch deadline is paused. Without it the
   *   deadline is armed immediately (a caller that cannot name its siblings).
   */
  const arm = ({ key, expected, context = {}, callId }) => {
    // A sibling that arms AFTER its batch already settled (the deadline fired, the turn
    // ended) is a straggler: its worktree must merge against the batch it missed, never
    // apply raw. Arming it as a fresh `expected`-sibling batch would leave it pending
    // until a deadline and then apply it on its own — clobbering the siblings that
    // already landed. So it arms a one-sibling batch that forces the merge.
    const previous = settled.get(key);
    const lateStraggler = previous !== undefined && !batches.has(key);
    const batch = ensure(key, lateStraggler ? 1 : expected, context);
    if (lateStraggler && previous.expected > 1) batch.forceMerge = true;
    const id = typeof callId === 'string' && callId.length > 0 ? callId : undefined;
    if (id !== undefined && !batch.joined.has(id)) batch.active.add(id);
    syncTimer(key, batch);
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
    const previous = settled.get(key);
    if (id !== undefined && (batches.get(key)?.joined.has(id) || previous?.joined.has(id) === true)) {
      return Promise.resolve(undefined);
    }
    // A sibling that reports after the batch already settled (turn end, dispose) has
    // nothing left to wait for. Its worktree is merged on its own — never applied
    // raw — when the batch it missed was a parallel one, so it cannot overwrite what
    // its siblings already landed.
    const straggler = previous !== undefined && !batches.has(key);
    const batch = ensure(key, straggler ? 1 : expected, context);
    if (straggler && previous.expected > 1) batch.forceMerge = true;
    if (id !== undefined) {
      batch.joined.add(id);
      // The sibling has reported: it no longer pauses the deadline.
      batch.active.delete(id);
    }
    if (success && workspace !== undefined) {
      batch.workspaces.push(workspace);
      if (owner !== undefined && owner !== null) batch.owners.set(workspace, owner);
    }
    batch.pending -= 1;
    if (batch.pending > 0) {
      syncTimer(key, batch);
      return Promise.resolve(undefined);
    }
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

  /**
   * Forget the settled bookkeeping for keys under `prefix`: a session is over, so the
   * entries no longer mean anything and their pre-batch file bytes (`baseSnapshot`)
   * should not be retained. An entry whose apply/merge is still in flight is dropped
   * once that promise settles — until then it is still what dedupes a repeat report
   * for a call the batch counted. A strictly newer batch for the same key keeps its
   * own record.
   */
  const releaseSettled = (prefix) => {
    for (const key of [...settled.keys()]) {
      if (prefix !== undefined && !key.startsWith(prefix)) continue;
      const running = inflight.get(key);
      if (running === undefined) {
        settled.delete(key);
        continue;
      }
      void running.then(() => {
        const current = inflight.get(key);
        if (current === undefined || current === running) settled.delete(key);
      });
    }
  };

  /**
   * A session went away: flush its pending batches (so accepted worktrees are not
   * stranded waiting for a sibling that will never report) and then drop the
   * matching `settled` records, releasing the buffered pre-batch bytes they hold.
   * Unlike {@link flushPrefix}, which a turn end also calls while stragglers may
   * still report, this is the terminal cleanup for a session.
   */
  const dispose = (prefix) => {
    flushPrefix(prefix);
    releaseSettled(prefix);
  };

  return { arm, join, pending, flushPrefix, whenSettled, dispose };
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

/**
 * The 0 ms pre-flight barrier for parallel `modify` calls dispatched in one assistant turn.
 *
 * A turn that emits three `modify` calls where one fails trivial argument validation at
 * t = 0 still runs the other two for minutes: DSH awaits the whole `Promise.all` before the
 * model can retry the failed call. The barrier removes that wait. Every `modify` call
 * validates its arguments synchronously, registers the outcome in a session-scoped batch,
 * and awaits that batch's seal. The seal runs on the next microtask, by which point every
 * sibling of the same synchronous tool-call fan-out has registered.
 *
 * - No registered call failed: every call proceeds exactly as before (a single `modify`, or
 *   a parallel batch that merges).
 * - Any registered call failed: the failing call returns its exact validation error and the
 *   valid siblings return immediately — no overlay created, no file touched, no model
 *   stream opened — so the model re-dispatches at once.
 *
 * Sealing clears the session's open batch first, so a later turn (or a straggler that
 * starts after the seal) always gets a fresh batch. Callers that are not `modify` never
 * enroll: a `scout` or `audit` sibling runs and succeeds even when a `modify` fails.
 */
export function createModifyPreflight() {
  /**
   * Open batches by session: the validation errors registered since the batch opened, and
   * the promise that resolves with them when the microtask seal runs.
   *
   * @type {Map<string, { errors: string[], sealed: Promise<string[]>, seal: (errors: string[]) => void }>}
   */
  const open = new Map();

  const batchFor = (sessionId) => {
    const existing = open.get(sessionId);
    if (existing !== undefined) return existing;
    /** @type {string[]} */
    const errors = [];
    /** @type {(errors: string[]) => void} */
    let seal = () => {};
    const sealed = new Promise((resolve) => { seal = resolve; });
    const batch = { errors, sealed, seal };
    open.set(sessionId, batch);
    queueMicrotask(() => {
      // Clear the slot before resolving: a later turn opens a fresh batch, never this one.
      if (open.get(sessionId) === batch) open.delete(sessionId);
      seal([...errors]);
    });
    return batch;
  };

  return {
    /**
     * Register one `modify` call's synchronous pre-flight outcome and await its batch's
     * seal. The registration is synchronous (it runs before this function's first `await`),
     * which is what lets every sibling of one tool-call fan-out land in the same batch.
     *
     * @param {string} sessionId session the call belongs to: the batch scope
     * @param {string | null | undefined} error the call's validation error, or `null` when
     *   it may run
     * @returns {Promise<{ ok: true } | { ok: false, firstError: string }>}
     */
    async enroll(sessionId, error) {
      const key = typeof sessionId === 'string' ? sessionId : '';
      const batch = batchFor(key);
      if (typeof error === 'string' && error.length > 0) batch.errors.push(error);
      const errors = await batch.sealed;
      if (errors.length === 0) return { ok: true };
      return { ok: false, firstError: errors[0] };
    },

    /** Open batches (diagnostics/tests): a seal clears its own entry. */
    pending() {
      return open.size;
    },

    /**
     * Seal every open batch now: a session is going away, and a caller waiting on a
     * microtask that may never run must still be released.
     */
    dispose() {
      for (const [key, batch] of [...open]) {
        if (open.get(key) === batch) open.delete(key);
        batch.seal([...batch.errors]);
      }
    },
  };
}
