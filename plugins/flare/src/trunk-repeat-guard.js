/**
 * Cross-round identical tool-call guard for the main trunk (ported from flare-code).
 *
 * The adapter observes every completed trunk round. Three identical consecutive rounds
 * still execute (the third is denied by DSH's `tools/pre-execute` hook with a nudge),
 * and a fourth identical round ends the turn with a warning instead of dispatching tools
 * again. State is kept per session, and full trailing assistant history is also scanned
 * so the same guard works for stateless callers that pass the whole transcript each time.
 */

export const TRUNK_REPEAT_NUDGE = 'Repeated identical tool call detected across 3 consecutive rounds. Do NOT repeat the same tool call; take a different action or emit your final answer now.';
export const TRUNK_REPEAT_WARNING = 'repeated identical tool calls detected across 4 consecutive trunk rounds; ending turn';
export const TRUNK_REPEAT_ERROR_INFO = { name: 'RepeatedToolCall', code: 'REPEATED_TOOL_CALL' };

function signatureKey(signature) {
  return JSON.stringify(signature);
}

/** Signature `[[name, arguments], ...]` from DSH assistant tool-call blocks. */
export function toolCallSignatureFromBlocks(blocks) {
  if (!Array.isArray(blocks)) return undefined;
  const calls = blocks
    .filter(block => block?.type === 'tool-call')
    .map(block => [
      String(block.name ?? ''),
      typeof block.arguments === 'string' ? block.arguments : JSON.stringify(block.arguments ?? {}),
    ]);
  return calls.length > 0 ? calls : undefined;
}

function historyToolSignature(message) {
  if (message?.role !== 'assistant') return undefined;
  const blocks = Array.isArray(message.content) ? message.content : [];
  const calls = blocks
    .filter(block => block?.type === 'tool-call')
    .map(block => [
      String(block.name ?? ''),
      typeof block.arguments === 'string' ? block.arguments : JSON.stringify(block.arguments ?? {}),
    ]);
  return calls.length > 0 ? signatureKey(calls) : undefined;
}

function argumentsEquivalent(parsed, raw) {
  if (typeof raw !== 'string') return false;
  try {
    return JSON.stringify(parsed) === JSON.stringify(JSON.parse(raw));
  } catch {
    return false;
  }
}

export class TrunkRepeatGuard {
  constructor() {
    /** @type {Map<string, { userKey: string, signatureKey: string | undefined, consecutiveIdenticalCalls: number }>} */
    this.sessions = new Map();
    /**
     * One pending per-call denial nudge per session, registered when a third identical
     * round is returned so DSH's `tools/pre-execute` can refuse execution and feed the
     * model an error result without running the worker/host tool body.
     * @type {Map<string, { calls: Map<string, { name: string, arguments: string }>, nudge: string }>}
     */
    this.nudges = new Map();
  }

  reset(sessionKey = '') {
    this.sessions.delete(sessionKey);
    this.nudges.delete(sessionKey);
  }

  resetAll() {
    this.sessions.clear();
    this.nudges.clear();
  }

  /**
   * Observe one completed trunk round's tool-call signature.
   * @param {{ sessionKey?: string, userKey: string, signature?: string[][], historyMessages?: any[] }} input
   * @returns {{ consecutiveIdenticalCalls: number, action: 'none' | 'nudge' | 'terminate' }}
   */
  observe({ sessionKey = '', userKey, signature = undefined, historyMessages = [] }) {
    // A new response supersedes any undelivered nudge from an earlier round.
    this.nudges.delete(sessionKey);
    const key = Array.isArray(signature) && signature.length > 0 ? signatureKey(signature) : undefined;
    if (key === undefined) {
      // A tool-free response ends the tool-call streak and starts the next round fresh.
      this.sessions.set(sessionKey, { userKey, signatureKey: undefined, consecutiveIdenticalCalls: 0 });
      return { consecutiveIdenticalCalls: 0, action: 'none' };
    }
    const previous = this.sessions.get(sessionKey);
    const stateNext = previous !== undefined
      && previous.userKey === userKey
      && previous.signatureKey === key
      ? previous.consecutiveIdenticalCalls + 1
      : 0;

    // Scan the trailing assistant tool-call rounds after the latest user message. This is
    // what lets a fresh adapter instance (or a test passing a static transcript) reach the
    // same verdict from history alone.
    let trailingKey;
    let trailingCount = 0;
    let lastUser = -1;
    for (let i = historyMessages.length - 1; i >= 0; i -= 1) {
      if (historyMessages[i]?.role === 'user') {
        lastUser = i;
        break;
      }
    }
    for (let i = historyMessages.length - 1; i > lastUser; i -= 1) {
      const message = historyMessages[i];
      if (message?.role === 'tool') continue;
      const sig = historyToolSignature(message);
      if (sig === undefined) {
        if (message?.role === 'assistant') break;
        continue;
      }
      if (trailingKey === undefined) {
        trailingKey = sig;
        trailingCount = 1;
      } else if (trailingKey === sig) {
        trailingCount += 1;
      } else {
        break;
      }
    }
    const historyNext = trailingKey !== undefined && trailingKey === key ? trailingCount : 0;
    const consecutiveIdenticalCalls = Math.max(stateNext, historyNext);
    this.sessions.set(sessionKey, { userKey, signatureKey: key, consecutiveIdenticalCalls });
    if (consecutiveIdenticalCalls >= 3) {
      // After ending the turn, the next turn starts cleanly.
      this.sessions.set(sessionKey, { userKey, signatureKey: undefined, consecutiveIdenticalCalls: 0 });
      return { consecutiveIdenticalCalls, action: 'terminate' };
    }
    if (consecutiveIdenticalCalls === 2) {
      return { consecutiveIdenticalCalls, action: 'nudge' };
    }
    return { consecutiveIdenticalCalls, action: 'none' };
  }

  /** Register the denial nudge for one round's repeated tool calls. */
  setNudge(sessionKey = '', calls = [], nudge = TRUNK_REPEAT_NUDGE) {
    const map = new Map();
    for (const call of calls) {
      if (typeof call?.id !== 'string' || call.id.length === 0) continue;
      map.set(call.id, {
        name: typeof call.name === 'string' ? call.name : '',
        arguments: typeof call.arguments === 'string' ? call.arguments : JSON.stringify(call.arguments ?? {}),
      });
    }
    if (map.size === 0) {
      this.nudges.delete(sessionKey);
      return;
    }
    this.nudges.set(sessionKey, { calls: map, nudge });
  }

  /**
   * Consume the pending denial nudge for a DSH `tools/pre-execute` execution, if any.
   * Matches by session + call id first, then falls back to name/arguments matching for
   * callers that omit execution identity in tests.
   */
  consumeNudge(exec) {
    const sessionId = exec?.agent?.session?.id
      ?? exec?.session?.id
      ?? exec?.sessionId
      ?? exec?.agent?.sessionId
      ?? exec?.agent?.id;
    const callId = typeof exec?.callId === 'string'
      ? exec.callId
      : (typeof exec?.id === 'string' ? exec.id : undefined);
    const candidates = sessionId !== undefined && this.nudges.has(sessionId)
      ? [[sessionId, this.nudges.get(sessionId)]]
      : [...this.nudges.entries()];
    for (const [key, entry] of candidates) {
      let matchedId;
      if (callId !== undefined && entry.calls.has(callId)) {
        matchedId = callId;
      } else {
        for (const [id, call] of entry.calls) {
          if (call.name === exec?.name
            && (exec?.arguments === undefined || argumentsEquivalent(exec.arguments, call.arguments))) {
            matchedId = id;
            break;
          }
        }
      }
      if (matchedId === undefined) continue;
      entry.calls.delete(matchedId);
      if (entry.calls.size === 0) this.nudges.delete(key);
      return entry.nudge;
    }
    return undefined;
  }
}
