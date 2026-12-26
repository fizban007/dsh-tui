/** Shared per-session Flare runtime state (derived caches, not the transcript). */

const promptTokensBySession = new Map();
const touchedFilesBySession = new Map();
const allowUnsafeSessions = new Set();
const approvalLocks = new Map();
/** Trunk continuation id the newest assistant message points at, per session. */
const trunkLeafBySession = new Map();
/** Live fork pins per continuation id: a pinned id must not be deleted yet. */
const continuationPins = new Map();
/** Deleters waiting for the last pin on a continuation id to release. */
const deferredContinuationDeletes = new Map();

export function recordPromptTokens(sessionId, promptTokens, maxModelLen) {
  if (typeof sessionId !== 'string' || sessionId.length === 0) return;
  promptTokensBySession.set(sessionId, {
    promptTokens: Number(promptTokens) || 0,
    maxModelLen: Number(maxModelLen) || 0,
  });
}

export function getPromptTokens(sessionId) {
  return promptTokensBySession.get(sessionId);
}

export function addTouchedFiles(sessionId, files) {
  if (typeof sessionId !== 'string' || sessionId.length === 0) return;
  let set = touchedFilesBySession.get(sessionId);
  if (set === undefined) {
    set = new Set();
    touchedFilesBySession.set(sessionId, set);
  }
  for (const file of files) {
    if (typeof file === 'string' && file.length > 0) set.add(file);
  }
}

export function getTouchedFiles(sessionId) {
  return touchedFilesBySession.get(sessionId) ?? new Set();
}

export function allowUnsafe(sessionId) {
  if (typeof sessionId === 'string') allowUnsafeSessions.add(sessionId);
}

export function isUnsafeAllowed(sessionId) {
  return allowUnsafeSessions.has(sessionId);
}

/**
 * Drop one session's `Allow for session` (`+unsafe`) grant without touching any other
 * per-session state — continuations, pins, touched files and approval locks survive.
 * Called when the session's approval policy returns to `ask`, so flagged worker actions
 * are screened again instead of inheriting a bypass from a previous full-access period.
 */
export function revokeSessionUnsafe(sessionId) {
  if (typeof sessionId === 'string' && sessionId.length > 0) allowUnsafeSessions.delete(sessionId);
}

export function clearSessionState(sessionId) {
  promptTokensBySession.delete(sessionId);
  touchedFilesBySession.delete(sessionId);
  allowUnsafeSessions.delete(sessionId);
  approvalLocks.delete(sessionId);
  trunkLeafBySession.delete(sessionId);
}

/**
 * Remember the continuation id the newest trunk turn ended on, so the session's
 * residual leaf can be retired when the session goes away.
 */
export function recordTrunkLeaf(sessionId, continuationId) {
  if (typeof sessionId !== 'string' || sessionId.length === 0) return;
  if (typeof continuationId !== 'string' || continuationId.length === 0) return;
  trunkLeafBySession.set(sessionId, continuationId);
}

export function getTrunkLeaf(sessionId) {
  return trunkLeafBySession.get(sessionId);
}

/**
 * Pin a continuation id for as long as something is forked from it — a worker's
 * first round, `/btw`, or compaction all name the trunk continuation as their
 * `parent_continuation_id`, and the server aborts a turn whose parent id was
 * deleted. Returns an idempotent release function.
 */
export function pinContinuation(continuationId) {
  if (typeof continuationId !== 'string' || continuationId.length === 0) return () => {};
  continuationPins.set(continuationId, (continuationPins.get(continuationId) ?? 0) + 1);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    unpinContinuation(continuationId);
  };
}

/** Release one pin; the last release runs any deferred delete for that id. */
export function unpinContinuation(continuationId) {
  if (typeof continuationId !== 'string' || continuationId.length === 0) return;
  const count = continuationPins.get(continuationId) ?? 0;
  if (count > 1) {
    continuationPins.set(continuationId, count - 1);
    return;
  }
  continuationPins.delete(continuationId);
  const pending = deferredContinuationDeletes.get(continuationId);
  if (pending === undefined) return;
  deferredContinuationDeletes.delete(continuationId);
  for (const deleter of pending) {
    try {
      deleter();
    } catch {
      /* best-effort eviction */
    }
  }
}

export function isContinuationPinned(continuationId) {
  return (continuationPins.get(continuationId) ?? 0) > 0;
}

/**
 * Whether any fork or worker still names a continuation id. A live pin means a turn or
 * worker is mid-flight against the current server, so switching endpoints now would
 * strand its `parent_continuation_id` on the old server (H2/race guard for `/servers`).
 * @returns {boolean} true when at least one continuation pin is held.
 */
export function hasActiveContinuationPins() {
  return continuationPins.size > 0;
}

/**
 * Retire a superseded continuation record: delete it now, or as soon as the last
 * pin on it releases. Nothing is deleted while a fork still names the id.
 */
export function retireContinuation(continuationId, deleteFn) {
  if (typeof continuationId !== 'string' || continuationId.length === 0) return;
  if (typeof deleteFn !== 'function') return;
  if (isContinuationPinned(continuationId)) {
    let pending = deferredContinuationDeletes.get(continuationId);
    if (pending === undefined) {
      pending = new Set();
      deferredContinuationDeletes.set(continuationId, pending);
    }
    pending.add(deleteFn);
    return;
  }
  try {
    deleteFn();
  } catch {
    /* best-effort eviction */
  }
}

export function withApprovalLock(sessionId, operation) {
  const key = sessionId ?? 'default';
  const previous = approvalLocks.get(key) ?? Promise.resolve();
  let release;
  const current = new Promise((resolve) => { release = resolve; });
  const chained = previous.then(() => current);
  approvalLocks.set(key, chained);
  return previous.then(async () => {
    try {
      return await operation();
    } finally {
      release();
      if (approvalLocks.get(key) === chained) approvalLocks.delete(key);
    }
  });
}
