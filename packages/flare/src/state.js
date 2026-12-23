/** Shared per-session Flare runtime state (derived caches, not the transcript). */

const promptTokensBySession = new Map();
const touchedFilesBySession = new Map();
const allowUnsafeSessions = new Set();
const approvalLocks = new Map();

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

export function clearSessionState(sessionId) {
  promptTokensBySession.delete(sessionId);
  touchedFilesBySession.delete(sessionId);
  allowUnsafeSessions.delete(sessionId);
  approvalLocks.delete(sessionId);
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
