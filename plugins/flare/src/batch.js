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
 * The pre-batch state a parallel batch hands its apply/merge: each changed path's file bytes
 * and permission bits, plus the entry kind of every ancestor of a changed path (re-audit
 * H07). Captured before the batch's first sibling lands and reused by every later flush of
 * the same key.
 * @typedef {{ bytes: Map<string, Buffer|undefined>, modes: Map<string, number|undefined>, ancestors: Map<string, string>, kinds?: Map<string, string> }} BaseSnapshot
 */

/**
 * The overlay directories of the workspaces a settlement retained for recovery, for the
 * disclosure a settlement that could not preserve (or threw mid-apply) attaches (Round-5
 * U15): the overlay's upper layer is the only remaining copy of whatever did not land, so
 * the result (or the thrown error) names where it is. Fakes without a `root` contribute
 * nothing.
 * @param {any[]} workspaces
 * @returns {string[]}
 */
function overlayPaths(workspaces) {
  const paths = [];
  for (const workspace of Array.isArray(workspaces) ? workspaces : []) {
    const root = workspace?.root;
    if (typeof root === 'string' && root.length > 0) paths.push(root);
  }
  return paths;
}

/**
 * @param {object} options
 * @param {(workspace: any, context: any, meta: { owners: Map<any, any>, lastJoiner: any, baseSnapshot?: BaseSnapshot, landed?: Map<string, any> }) => Promise<any>} options.apply apply one accepted worktree (capturing `meta.baseSnapshot` before it writes)
 * @param {(workspaces: any[], context: any, meta: { owners: Map<any, any>, lastJoiner: any, baseSnapshot?: BaseSnapshot, landed?: Map<string, any> }) => Promise<any>} options.merge 3-way merge several (`meta.landed` = what earlier settlements of the same key already landed)
 * @param {(applied: any, context: any) => void} [options.onApplied] notified once per batch
 * @param {(outcome: { applied?: any, error?: any, missing: number }, context: any) => void} [options.onLateSettled]
 *   called when a batch settles with no awaiting caller (deadline, turn end, session
 *   dispose, or a last joiner counted without an owner) — `missing` is how many
 *   expected siblings never reported
 * @param {number} [options.deadlineMs] bounded-completion window (tests shrink it)
 */
export function createModifyBatcher({ apply, merge, onApplied, onLateSettled, deadlineMs = MODIFY_BATCH_DEADLINE_MS } = /** @type {any} */ ({})) {
  const batches = new Map();
  /**
   * Keys whose batch already settled, each with the call ids it counted, how
   * many siblings it expected, the pre-batch base it captured and the paths its
   * settlements landed: a sibling that reports again is ignored, and a
   * straggler that never joined is merged (never applied raw) when its batch was
   * a parallel one — so it cannot bypass the 3-way merge and clobber the files
   * and `.git/` of the siblings that already landed, or replace a landed file with
   * a directory (or the reverse) unseen (re-audit H08).
   */
  const settled = new Map();
  /**
   * The tail of each key's settlement chain, by key — what {@link whenSettled} waits on.
   *
   * Every apply/merge for one key is chained behind the previous one, and the value here
   * is the never-rejecting promise at the end of that chain, so awaiting it awaits every
   * settlement queued for the key before it (review F03).
   */
  const inflight = new Map();

  /**
   * Add the paths a settlement landed to the key's record, with the owner they belong to.
   *
   * A sibling that reports after the batch flushed settles alone, and its merge only sees
   * its own changes: without this record of what the earlier settlement already put in the
   * repository, a late sibling writing `f/child` over a landed file `f` (or `f` over a
   * landed `f/child`) replaced it with no structural conflict at all (re-audit H08).
   *
   * The owner of each path comes from the settlement's own `modified_path_owners` map when
   * it carries one — a merge attributes every landed path (and candidate) to the sibling
   * that produced it (Round-3 R16). `fallbackOwner` (the awaiting last joiner, or the batch's
   * single owner) covers a single-workspace apply with no per-path map: one workspace, one
   * owner, so every path it landed is its own.
   * @param {Map<string, any>} landed
   * @param {any} applied
   * @param {any} fallbackOwner
   */
  const recordLanded = (landed, applied, fallbackOwner) => {
    if (!(landed instanceof Map)) return;
    const paths = Array.isArray(applied?.modified_paths) ? applied.modified_paths : [];
    const owners = applied?.modified_path_owners;
    const perPath = owners !== null && typeof owners === 'object' && !Array.isArray(owners) ? owners : undefined;
    for (const rel of paths) {
      if (typeof rel !== 'string' || rel.length === 0) continue;
      // Own keys only: `rel` is a repository path and must never resolve off the prototype.
      const owner = perPath !== undefined && Object.hasOwn(perPath, rel) ? perPath[rel] : undefined;
      landed.set(rel, owner === undefined || owner === null ? fallbackOwner : owner);
    }
  };

  /** Apply one accepted worktree or merge several; `undefined` when none was accepted. */
  const settle = async (workspaces, context, lastJoiner, batch, forceMerge = false, baseSnapshot = undefined, landed = undefined) => {
    if (workspaces.length === 0) return undefined;
    // `meta` tells the apply/merge who owns which worktree and which owner is
    // awaiting this result: only that sibling reports its own conflicts in its
    // tool result, everything else goes to the notice channel. `baseSnapshot` is
    // the pre-batch bytes/modes of a parallel batch, so a merge that runs after an
    // earlier sibling landed still knows the state everyone started from. `landed`
    // (`Map<rel, owner>`) is what earlier settlements of this key already landed, so a
    // late sibling's merge can see the entries its paths would replace (re-audit H08).
    const meta = {
      owners: batch.owners,
      lastJoiner,
      ...(baseSnapshot === undefined ? {} : { baseSnapshot }),
      ...(landed instanceof Map && landed.size > 0 ? { landed } : {}),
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
    // A parallel batch (or a straggler of one) needs the pre-batch bytes, modes and ancestor
    // entry kinds: its first flush may land only one sibling, after which the live
    // repository no longer holds the state the remaining sibling edited from. The snapshot
    // is created once and reused by every later flush of this key.
    const baseSnapshot = counted?.baseSnapshot
      ?? (expectedCount > 1 || batch.forceMerge === true
        ? { bytes: new Map(), modes: new Map(), ancestors: new Map() }
        : undefined);
    // What earlier settlements of this key already landed (`Map<rel, owner>`): a late
    // sibling's merge checks its proposed paths against these, so it cannot replace a
    // landed file with a directory, or a landed subtree with a file (re-audit H08). The
    // record is shared across every settlement of the key, exactly like `baseSnapshot`.
    const landed = counted?.landed instanceof Map ? counted.landed : new Map();
    settled.set(key, {
      joined: counted === undefined ? batch.joined : new Set([...counted.joined, ...batch.joined]),
      expected: expectedCount,
      ...(baseSnapshot === undefined ? {} : { baseSnapshot }),
      landed,
    });
    // Bounded memory: a long session settles many keys.
    if (settled.size > 256) settled.delete(settled.keys().next().value);
    const missing = Math.max(0, batch.pending);
    /** This batch's own apply/merge, with its worktrees released once it is over. */
    const settleThisBatch = async () => {
      const { workspaces, context } = batch;
      /** Whether the settlement could not preserve a conflict's content: the workspace stays. */
      let keepWorkspaces = false;
      /** Overlay directories kept for recovery, disclosed in the result or the error. */
      const retained = [];
      try {
        const applied = await settle(workspaces, context, lastJoiner, batch, batch.forceMerge === true, baseSnapshot, landed);
        // Record what this settlement landed before the next settlement for the key
        // starts (the chain runs them one after another), so the record is complete when a
        // late sibling merges against it (re-audit H08).
        const fallbackOwner = batch.owners.size === 1 ? [...batch.owners.values()][0] : undefined;
        recordLanded(landed, applied, lastJoiner ?? fallbackOwner);
        // A settlement that could not preserve some conflict's content has its overlay
        // upper layer as the only remaining copy of it: keep the workspace for recovery
        // instead of disposing it (Round-4 T16/T20), and say where it is (Round-5 U15).
        keepWorkspaces = applied?.unpreserved === true;
        if (keepWorkspaces) {
          for (const entry of overlayPaths(workspaces)) retained.push(entry);
          if (retained.length > 0 && applied !== null && typeof applied === 'object') {
            return { ...applied, retained_overlays: retained };
          }
        }
        return applied;
      } catch (error) {
        // A settlement that threw (a candidate write the filesystem refused, a mid-apply
        // failure) may have left content that exists only in the overlay's upper layer:
        // keep every workspace of this batch and disclose where they are (Round-5 U15).
        keepWorkspaces = true;
        for (const entry of overlayPaths(workspaces)) retained.push(entry);
        if (retained.length > 0 && error instanceof Error) {
          error.message = `${error.message} — overlay kept for recovery at ${retained.join(', ')}`;
        }
        throw error;
      } finally {
        // The batch owns every worktree handed to it (a worker that returned early
        // must not dispose its upper layer before the merge reads it): release them
        // once the apply/merge is over, whatever its outcome.
        if (!keepWorkspaces) {
          await Promise.all(workspaces.map(workspace =>
            typeof workspace?.dispose === 'function' ? workspace.dispose().catch(() => {}) : undefined));
        }
      }
    };
    // Settlements for one key run one after another, never side by side. A late sibling
    // of an already-flushed batch (a straggler joining while the earlier apply is still
    // writing) used to start its merge at once, and the earlier apply — finishing last —
    // replaced the later sibling's work with no conflict at all (review F03). Chaining the
    // new settlement behind the previous one for this key means the earlier apply lands
    // first and the later sibling then merges against it (and against the shared
    // pre-batch base), so neither can silently overwrite the other.
    const previous = inflight.get(key);
    batch.done = previous === undefined ? settleThisBatch() : previous.then(() => settleThisBatch());
    // A flush with no awaiting caller reports through `onLateSettled`: a late flush
    // (deadline, turn end, session dispose) and equally the last joiner of a batch that
    // has no owner — a sibling counted from a `tool/result` DSH never dispatched (a
    // refused approval, a policy refusal). Only a joiner that owns a tool call reads the
    // apply/merge outcome, so without `lastJoiner` the failure would vanish otherwise
    // (review F04).
    if ((late || lastJoiner === undefined) && typeof onLateSettled === 'function') {
      // Nobody awaits this flush, so the outcome is reported instead of vanishing.
      batch.done.then(
        applied => { try { onLateSettled({ applied, missing }, batch.context ?? {}); } catch { /* a notice never interrupts */ } },
        error => { try { onLateSettled({ error, missing }, batch.context ?? {}); } catch { /* a notice never interrupts */ } },
      );
    }
    // A late flush has no caller to surface a failure to.
    batch.done.catch(() => {});
    // The new tail of the key's settlement chain: it settles only after every earlier
    // settlement for this key, so awaiting it covers the whole chain (review F03).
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
   * Resolves once every apply/merge started for keys under `prefix` — and every
   * settlement chained behind one — has finished (never rejects). The next model request
   * awaits this, so the model never reads the repository while a batch it was told about
   * is still landing: a straggler that chained its merge behind a paused apply keeps the
   * gate closed until the whole chain — the earlier apply and then the merge — is done
   * (review F03).
   */
  const whenSettled = async (prefix) => {
    for (;;) {
      const running = [...inflight].filter(([key]) => prefix === undefined || key.startsWith(prefix));
      if (running.length === 0) return;
      await Promise.all(running.map(([, done]) => done));
      // A settlement chained onto one of the tails while this gate waited is the next
      // tail; the loop awaits it too. A tail still in the map (its own removal handler
      // has not run yet) is settled and dropped here so the loop always makes progress.
      for (const [key, done] of running) {
        if (inflight.get(key) === done) inflight.delete(key);
      }
    }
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
