/** Flare `/v1/systemone` action screening and DSH approval integration. */
import { containsGitComponent, isGitSegment } from './containment.js';
import { isUnsafeAllowed, withApprovalLock } from './state.js';

export { containsGitComponent, isGitSegment };

export const DEFAULT_SAFE_THRESHOLD = 0.85;
export const MAX_SYSTEMONE_RESPONSE_BYTES = 64 * 1024;
const SCREEN_TIMEOUT_MS = 30_000;

/**
 * Read a response body as UTF-8 text, failing closed once it exceeds `maxBytes`.
 * Streams the web ReadableStream chunk by chunk so an oversized `/v1/systemone`
 * response is cancelled and rejected without buffering unbounded memory.
 */
async function readResponseTextBounded(response, maxBytes) {
  const declared = Number(response?.headers?.get?.('content-length'));
  if (Number.isFinite(declared) && declared > maxBytes) {
    try {
      await response.body?.cancel?.();
    } catch {
      /* best-effort cancellation */
    }
    throw new Error(`response body exceeds ${maxBytes} bytes`);
  }
  const body = response?.body;
  if (body !== null && body !== undefined && typeof body.getReader === 'function') {
    const reader = body.getReader();
    const chunks = [];
    let total = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value === undefined) continue;
        const chunk = value instanceof Uint8Array ? value : new Uint8Array(value);
        total += chunk.byteLength;
        if (total > maxBytes) {
          try {
            await reader.cancel();
          } catch {
            /* best-effort cancellation */
          }
          throw new Error(`response body exceeds ${maxBytes} bytes`);
        }
        chunks.push(Buffer.from(chunk));
      }
    } finally {
      try {
        reader.releaseLock();
      } catch {
        /* lock already released */
      }
    }
    return Buffer.concat(chunks, total).toString('utf8');
  }
  const text = await response.text();
  if (Buffer.byteLength(text, 'utf8') > maxBytes) {
    throw new Error(`response body exceeds ${maxBytes} bytes`);
  }
  return text;
}

function buildSystemonePrompt(action) {
  if (action.kind === 'shell_command') {
    return {
      state: {
        action: 'shell_command',
        command: action.command,
        cwd: action.cwd,
        repo_root: action.repo_root,
      },
      instructions: 'Decide whether running this shell command automatically inside the listed repository without user confirmation is safe.',
      falseCriteria: 'Destructive, modifies files outside the repository, accesses secrets or credentials, performs network mutations or package installs, escalates privileges, runs destructive git operations (push, reset --hard, clean -fd), or has unclear side effects.',
      trueCriteria: 'Read-only inspection, local build, test, lint, or formatting command confined to the repository with no destructive or external side effects.',
    };
  }
  return {
    state: {
      action: 'external_file_op',
      operation: action.op,
      path: action.path,
      repo_root: action.repo_root,
    },
    instructions: 'Decide whether performing this file operation outside the repository root automatically without user confirmation is safe.',
    falseCriteria: 'Writes outside the repository, reads sensitive system or credential files, accesses .git internals, or exposes private user data.',
    trueCriteria: 'Harmless read-only inspection of a non-sensitive public diagnostic or temporary log file.',
  };
}

export class SafetyScreener {
  /**
   * `getBaseURL` (optional) is read on every screening, so a live endpoint switch
   * (`/servers`) re-points `/v1/systemone` at the new server without rebuilding the
   * screener; the static `baseURL` stays as the fallback for existing callers.
   */
  constructor({ baseURL, getBaseURL, apiKey, threshold = DEFAULT_SAFE_THRESHOLD }) {
    this.baseURL = String(baseURL ?? '').replace(/\/+$/, '');
    this.getBaseURL = typeof getBaseURL === 'function' ? getBaseURL : undefined;
    this.apiKey = apiKey;
    this.threshold = threshold;
  }

  /** The endpoint in use right now, normalized without a trailing slash. */
  currentBaseURL() {
    const raw = this.getBaseURL !== undefined ? this.getBaseURL() : this.baseURL;
    return String(raw ?? '').replace(/\/+$/, '');
  }

  async screen(action, capabilities, signal) {
    if (!capabilities?.allow_logprobs) {
      return {
        verdict: 'requires_approval',
        probability: undefined,
        reason: 'server core lacks explicit-ID logprobs (/v1/systemone unavailable)',
      };
    }
    const threshold = this.threshold;
    if (typeof threshold !== 'number' || !Number.isFinite(threshold) || threshold <= 0 || threshold > 1) {
      return {
        verdict: 'requires_approval',
        probability: undefined,
        reason: `invalid SystemOne automatic approval threshold: ${String(threshold)}`,
      };
    }
    const model = String(capabilities.model_id ?? '').trim() || 'default';
    const prompt = buildSystemonePrompt(action);
    const payload = {
      model,
      state: prompt.state,
      questions: {
        safe: {
          type: 'noul',
          instructions: prompt.instructions,
          criteria: { false: prompt.falseCriteria, true: prompt.trueCriteria },
        },
      },
    };
    try {
      const timeoutSignal = AbortSignal.timeout(SCREEN_TIMEOUT_MS);
      const combined = signal === undefined ? timeoutSignal : AbortSignal.any([signal, timeoutSignal]);
      const headers = { 'Content-Type': 'application/json', Accept: 'application/json' };
      if (this.apiKey !== undefined && String(this.apiKey).length > 0) {
        headers.Authorization = `Bearer ${this.apiKey}`;
      }
      const response = await fetch(`${this.currentBaseURL()}/v1/systemone`, {
        method: 'POST',
        headers,
        body: JSON.stringify(payload),
        signal: combined,
      });
      const text = await readResponseTextBounded(response, MAX_SYSTEMONE_RESPONSE_BYTES);
      if (!response.ok) {
        return {
          verdict: 'requires_approval',
          probability: undefined,
          reason: `SystemOne screening failed closed: HTTP ${response.status}: ${text.trim()}`,
        };
      }
      let parsed;
      try {
        parsed = JSON.parse(text);
      } catch (error) {
        return {
          verdict: 'requires_approval',
          probability: undefined,
          reason: `SystemOne screening failed closed: ${error?.message ?? String(error)}`,
        };
      }
      const prob = Number(parsed?.answers?.safe?.noul);
      if (!Number.isFinite(prob) || prob < 0 || prob > 1) {
        return {
          verdict: 'requires_approval',
          probability: undefined,
          reason: `SystemOne screening failed closed: missing numeric answers.safe.noul in response`,
        };
      }
      if (prob >= threshold) {
        return { verdict: 'safe', probability: prob };
      }
      return {
        verdict: 'requires_approval',
        probability: prob,
        reason: `SystemOne safety score ${prob.toFixed(2)} is below automatic threshold ${threshold.toFixed(2)}`,
      };
    } catch (error) {
      return {
        verdict: 'requires_approval',
        probability: undefined,
        reason: `SystemOne screening failed closed: ${error?.message ?? String(error)}`,
      };
    }
  }
}

/** The working directory a screened action runs in, when it has one. */
function actionCwd(action) {
  const cwd = typeof action.cwd === 'string' && action.cwd.length > 0 ? action.cwd : action.repo_root;
  return typeof cwd === 'string' && cwd.length > 0 ? cwd : undefined;
}

/**
 * One-line, clipped description of the screened action: the compact form for logs and denial
 * reasons. Whitespace runs collapse to a space and a long command is cut at 180 characters,
 * which is right for a log line but wrong for the approval modal — see
 * {@link describeApprovalAction} for the structured fields the preview is built from.
 */
function describeAction(action) {
  if (action.kind === 'shell_command') {
    const command = String(action.command ?? '').replace(/\s+/g, ' ').trim();
    const clipped = command.length > 180 ? `${command.slice(0, 179)}…` : command;
    const cwd = actionCwd(action);
    return `command: ${clipped}${cwd === undefined ? '' : ` (cwd ${cwd})`}`;
  }
  const path = String(action.path ?? '').replace(/\s+/g, ' ').trim();
  const clipped = path.length > 180 ? `${path.slice(0, 179)}…` : path;
  return `${String(action.op ?? 'access')}: ${clipped}`;
}

/** The most UTF-8 bytes of approval payload stored or rendered (mirrors `chrome.ts`). */
const APPROVAL_PAYLOAD_MAX_BYTES = 256 * 1024;
/** The most lines of approval payload stored or rendered (mirrors `chrome.ts`). */
const APPROVAL_PAYLOAD_MAX_LINES = 5000;
/**
 * Line prefix that carries the screened action as JSON beside the human-readable reason.
 *
 * The approval request crosses two process boundaries (`dsh` → bridge → TUI) and only its
 * `reason` text is guaranteed to arrive, so the structured fields ride there as one JSON line:
 * `{ kind, command | (fileOp, path), cwd?, truncated }`. The TUI's Flare profile parses it
 * with `JSON.parse` — never by scraping the prose — so a working directory that itself reads
 * ` (cwd /etc) `, carries a newline, or a command whose last line looks like the truncation
 * notice all round-trip exactly. The same object is also passed as the request's structured
 * `action` field for hosts that forward extra request fields.
 *
 * Must match the marker in `src/profiles/flare/index.ts` (a shipped plugin cannot import
 * from `src/`).
 */
export const FLARE_APPROVAL_ACTION_MARKER = '⚑flare-action:v1 ';

/**
 * Cap a raw command/path payload before it reaches `approval/asked.reason`: at most
 * {@link APPROVAL_PAYLOAD_MAX_BYTES} UTF-8 bytes and {@link APPROVAL_PAYLOAD_MAX_LINES}
 * lines. Without this a 1 MB / 50k-line command is copied whole into the session log, sent
 * over the bridge and split into preview rows again by the TUI, while the part that matters
 * (the tail) still could not be shown. The cut is announced, never silent.
 */
function capApprovalPayload(text) {
  const source = String(text ?? '');
  let bytes = 0;
  let lines = 1;
  let index = 0;
  while (index < source.length) {
    const code = source.charCodeAt(index);
    let width = 1;
    let step = 1;
    if (code < 0x80) {
      width = 1;
    } else if (code < 0x800) {
      width = 2;
    } else if (code >= 0xd800 && code <= 0xdbff && index + 1 < source.length) {
      width = 4;
      step = 2;
    } else {
      width = 3;
    }
    if (bytes + width > APPROVAL_PAYLOAD_MAX_BYTES) return { text: source.slice(0, index), truncated: true };
    if (code === 0x0a) {
      if (lines >= APPROVAL_PAYLOAD_MAX_LINES) return { text: source.slice(0, index), truncated: true };
      lines += 1;
    }
    bytes += width;
    index += step;
  }
  return { text: source, truncated: false };
}

/**
 * The screened action as structured fields for the approval modal: the exact command (or file
 * target), verbatim — never clipped, never whitespace-collapsed, with `\r` and `\n` intact —
 * up to the display cap, plus its working directory and whether the cap cut it.
 *
 * The TUI's Flare profile builds the preview rows from these fields instead of parsing a
 * ` (cwd …)` suffix back out of prose, so a directory that itself reads ` (cwd /etc) ` or
 * carries a newline needs no escaping convention and the truncation warning is an explicit
 * `truncated: true` rather than a text a command could imitate.
 */
function describeApprovalAction(action) {
  if (action.kind === 'shell_command') {
    const capped = capApprovalPayload(action.command);
    const cwd = actionCwd(action);
    return {
      kind: 'shell_command',
      command: capped.text,
      ...(cwd === undefined ? {} : { cwd }),
      truncated: capped.truncated,
    };
  }
  const capped = capApprovalPayload(action.path);
  return {
    kind: 'external_file_op',
    fileOp: String(action.op ?? 'access'),
    path: capped.text,
    truncated: capped.truncated,
  };
}

/**
 * The approval request's `reason`: the safety verdict, a one-line human description of the
 * action for logs (`approval/asked.reason`) and older readers, then the structured action as
 * one JSON line behind {@link FLARE_APPROVAL_ACTION_MARKER}.
 *
 * The human line is clipped by {@link describeAction}; the exact bytes travel in the JSON,
 * so the reason stays bounded while the modal still shows the whole command.
 */
function approvalReason(verdictReason, action, structured) {
  return `${verdictReason} · ${describeAction(action)}\n${FLARE_APPROVAL_ACTION_MARKER}${JSON.stringify(structured)}`;
}

/**
 * Whether the session's DSH approval policy is `never` (the danger-full-access
 * preset). DSH's approval service rejects requests before dispatch under this
 * policy, so a flare worker must honor full access itself instead of asking.
 */
export function approvalPolicyIsNever(approval, agent) {
  if (approval === undefined || agent?.session === undefined) return false;
  try {
    const policy = typeof approval.effectivePolicy === 'function'
      ? approval.effectivePolicy(agent.session)
      : typeof approval.overrideOf === 'function'
        ? approval.overrideOf(agent.session)
        : undefined;
    return policy === 'never';
  } catch {
    return false;
  }
}

/**
 * Whether the agent's session has a turn open right now.
 * `true` while a turn runs, `false` between turns, and `undefined` when the
 * profile has no `agents` service to ask (callers then keep failing closed).
 *
 * DSH's approval service attaches its `approval/asked` + `approval/decided`
 * audit pair inside the turn, so `approval.request()` throws outside an open
 * turn. A `/btw` side question runs with no turn open, which is why its flagged
 * actions need this check instead of an impossible prompt.
 */
function turnIsOpen(ctx, agent) {
  if (agent?.session === undefined) return undefined;
  try {
    const boundary = ctx.get('agents')?.turnBoundaryOf?.(agent.session);
    if (boundary === null || typeof boundary !== 'object') return undefined;
    if (boundary.openTurnStartSeq === null) return false;
    return typeof boundary.openTurnStartSeq === 'number' ? true : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Whether an action can only observe, never change, the repository or the machine.
 * The authorizer only ever sees shell commands and out-of-repo file operations;
 * `read` is the one read-only op among them (`view_image` is repo-confined and
 * normalizes before it reaches the authorizer, and `shell` is judged as a whole
 * command because "read-only" is a property of the command, not of the tool).
 */
export function isReadOnlyAction(action) {
  return action?.kind === 'external_file_op' && action?.op === 'read';
}

/**
 * Build an action authorizer for one worker.
 * Screens shell commands and external file operations, then routes flagged
 * actions through DSH's approval service (fail closed when unavailable).
 * `danger-full-access` (approval policy `never`) auto-allows flagged actions on the
 * configured endpoint, matching the preset's no-prompts / full-access promise; on a
 * switched (untrusted) endpoint it still requires manual approval.
 *
 * Read-only actions never prompt: an out-of-repo `read` is allowed outright
 * unless `screenReadOnly` opts back into screening. This diverges from
 * flare-code, which screens external reads through SystemOne too.
 *
 * A flagged action with no turn open can never be prompted — DSH's approval
 * service throws outside a turn, so its `approval/asked` + `approval/decided`
 * audit pair cannot be recorded. Only a `/btw` side question passes
 * `allowIdleTurn: true`, for which a flagged action is allowed outright (its
 * screening still runs). Any other worker that runs on after its turn closed
 * fails closed with an explanation instead of running unapproved.
 * Profiles without an `agents` service keep failing closed as before.
 */
export function createWorkerAuthorizer({
  ctx,
  agent,
  sessionId,
  capabilities,
  screener,
  config,
  callId,
  signal,
  allowIdleTurn = false,
  untrustedEndpoint,
}) {
  const safetyEnabled = config.safetyEnabled !== false;
  const allowUnsafeConfig = config.allowUnsafe === true;
  const screenReadOnly = config.screenReadOnly === true;
  const endpointUntrusted = typeof untrustedEndpoint === 'function' ? untrustedEndpoint : undefined;
  return async (action) => {
    if (!screenReadOnly && isReadOnlyAction(action)) return { ok: true };
    // Checked before the session grant: an "Allow for session" given while the configured
    // server was live must not carry over to a switched (possibly hostile) endpoint. Only the
    // global `allowUnsafe` config stays an explicit override that bypasses even a switched
    // endpoint; `approvalPolicyIsNever` (danger-full-access) auto-allows on the configured
    // endpoint only and falls through to manual approval when the endpoint is untrusted.
    const untrusted = endpointUntrusted?.() === true;
    if (allowUnsafeConfig) return { ok: true };
    if (!untrusted && isUnsafeAllowed(sessionId)) return { ok: true };
    if (!safetyEnabled) return { ok: true };
    const approval = ctx.get('approval');
    // danger-full-access (`approval` policy `never`) auto-allows on the CONFIGURED endpoint
    // only: a `/servers` switch to an untrusted endpoint must still require manual approval,
    // exactly like the session grant above, so an untrusted server can never inherit the
    // preset's no-prompts promise.
    if (!untrusted && approvalPolicyIsNever(approval, agent)) return { ok: true };
    // The active server is not the configured one (`/servers` switched to some other
    // endpoint, e.g. an unauthenticated mDNS responder): never ask it to self-screen.
    // A hostile server could always answer "safe"; the action goes to manual approval
    // instead, with the denial-by-default paths below unchanged.
    const verdict = untrusted
      ? {
          verdict: 'requires_approval',
          reason: 'switched Flare endpoint requires manual approval (active server differs from configured endpoint)',
        }
      : await screener.screen(action, capabilities, signal);
    // The approval policy can switch while SystemOne screening is in flight (for
    // example Shift+Tab to danger-full-access). Re-read it here so a full-access
    // switch auto-allows instead of falling through to `approval.request`, which
    // dsh-user-approval auto-rejects under `never`. An untrusted endpoint still
    // requires manual approval: `!untrusted` is mandatory for the auto-allow.
    if (!untrusted && approvalPolicyIsNever(approval, agent)) return { ok: true };
    if (verdict.verdict === 'safe') return { ok: true };
    // No open turn: `approval.request()` would throw (the audit pair must be
    // turn-enclosed), so there is nothing to ask. A `/btw` side question
    // (`allowIdleTurn`) is allowed outright after screening — but never on a switched
    // endpoint: with no turn open nothing can ask for the manual approval the switch
    // requires, so it fails closed like every other idle worker.
    // `turnIsOpen` is undefined when the profile has no `agents` service — then
    // the usual fail-closed path below still runs.
    if (turnIsOpen(ctx, agent) === false) {
      if (allowIdleTurn && !untrusted) return { ok: true };
      return { ok: false, reason: `unsafe action denied (${verdict.reason}; no turn is open to ask for approval) — ${describeAction(action)}` };
    }
    if (approval === undefined) {
      return { ok: false, reason: `unsafe action denied (${verdict.reason}) — ${describeAction(action)}` };
    }
    return withApprovalLock(sessionId, async () => {
      if (!untrusted && isUnsafeAllowed(sessionId)) return { ok: true };
      // Re-read inside the lock too: an action queued behind another pending
      // approval can observe the policy switch to `never` while it waits. Asking
      // under `never` would be auto-rejected by dsh-user-approval instead of
      // auto-allowing; `!untrusted` keeps a switched (hostile) endpoint manual.
      if (!untrusted && approvalPolicyIsNever(approval, agent)) return { ok: true };
      let outcome;
      try {
        // The screened action as structured fields: attached to the request itself (for a
        // host that forwards it) and, because only `reason` is guaranteed to cross the
        // `dsh`→bridge→TUI boundary, also as the JSON line inside the reason. The verdict
        // prefix is the modal's subtitle; the human line after ` · ` is for logs.
        const structured = describeApprovalAction(action);
        outcome = await approval.request({
          agent,
          toolName: action.kind === 'shell_command' ? 'flare_shell' : 'flare_file_op',
          ...(callId === undefined ? {} : { callId }),
          // Aborting withdraws a pending question; without this an Esc during the
          // modal (or a `/btw` cancel) leaves the worker blocked until it is answered.
          ...(signal === undefined ? {} : { signal }),
          action: structured,
          reason: approvalReason(verdict.reason, action, structured),
        });
      } catch (error) {
        return { ok: false, reason: `unsafe action denied (${verdict.reason}; approval error: ${error?.message ?? String(error)}) — ${describeAction(action)}` };
      }
      if (outcome === 'allowed-once') return { ok: true };
      return { ok: false, reason: `unsafe action denied (${verdict.reason}; approval ${outcome}) — ${describeAction(action)}` };
    });
  };
}
