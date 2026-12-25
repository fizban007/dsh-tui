/** Flare `/v1/systemone` action screening and DSH approval integration. */
import { isUnsafeAllowed, withApprovalLock } from './state.js';

export const DEFAULT_SAFE_THRESHOLD = 0.85;
const SCREEN_TIMEOUT_MS = 30_000;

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
      const text = await response.text();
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
      if (prob >= this.threshold) {
        return { verdict: 'safe', probability: prob };
      }
      return {
        verdict: 'requires_approval',
        probability: prob,
        reason: `SystemOne safety score ${prob.toFixed(2)} is below automatic threshold ${this.threshold.toFixed(2)}`,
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
 * {@link describeActionDetail} for the payload the preview is built from.
 */
function describeAction(action) {
  if (action.kind === 'shell_command') {
    const command = String(action.command ?? '').replace(/\s+/g, ' ').trim();
    const clipped = command.length > 180 ? `${command.slice(0, 179)}…` : command;
    const cwd = actionCwd(action);
    return `command: ${clipped}${cwd === undefined ? '' : ` (cwd ${cwd})`}`;
  }
  return `${String(action.op ?? 'access')}: ${String(action.path ?? '')}`;
}

/** The most UTF-8 bytes of approval payload stored or rendered (mirrors `chrome.ts`). */
const APPROVAL_PAYLOAD_MAX_BYTES = 256 * 1024;
/** The most lines of approval payload stored or rendered (mirrors `chrome.ts`). */
const APPROVAL_PAYLOAD_MAX_LINES = 5000;
/**
 * Appended to a capped approval payload as its own line. It must match
 * `APPROVAL_TRUNCATED_WARNING_TEXT` in the TUI's `src/ui/chrome.ts` (a shipped plugin cannot
 * import from `src/`, so the wording is kept identical by hand): the modal hoists a row
 * carrying exactly this text to the top and styles it as the truncation warning, so the user
 * is told the command they are asked to approve is NOT shown in full.
 */
const APPROVAL_TRUNCATED_NOTICE = '⚠ command truncated (exceeds display cap — reject if unsure)';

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
 * Exact description of the screened action for the approval modal's preview: the raw command
 * (or file target) verbatim — never clipped, never whitespace-collapsed, with `\r` and `\n`
 * intact — up to the display cap, past which the payload is cut and stamped with
 * {@link APPROVAL_TRUNCATED_NOTICE} on its own line.
 *
 * The TUI's Flare profile splits this payload into one preview row per line and the modal
 * renders control characters as visible glyphs plus a warning row. A clipped one-liner could
 * therefore never show the tail of a long command (`echo … ; curl … | sh` is decided by the
 * last 20 characters, not the first 179) nor let a raw `\r` overwrite its own visible prefix
 * be seen for what it is. Only the verdict prefix needs to stay short: it is the subtitle.
 */
function describeActionDetail(action) {
  if (action.kind === 'shell_command') {
    const capped = capApprovalPayload(action.command);
    const cwd = actionCwd(action);
    // The `(cwd …)` suffix goes directly after the command and the truncation notice
    // follows it on its own line: the TUI's Flare profile parses that suffix from the end
    // of the payload, and the approval modal hoists a row reading exactly
    // {@link APPROVAL_TRUNCATED_NOTICE} to the top. Gluing the suffix onto the notice line
    // lost both — the notice stopped being recognised (it read `⚠ … (cwd …)`) and a
    // directory carrying `(` / `)` broke the suffix parse.
    const suffix = cwd === undefined ? '' : ` (cwd ${cwd})`;
    const notice = capped.truncated ? `\n${APPROVAL_TRUNCATED_NOTICE}` : '';
    return `command: ${capped.text}${suffix}${notice}`;
  }
  const capped = capApprovalPayload(action.path);
  const path = capped.truncated ? `${capped.text}\n${APPROVAL_TRUNCATED_NOTICE}` : capped.text;
  return `${String(action.op ?? 'access')}: ${path}`;
}

/**
 * Whether the session's DSH approval policy is `never` (the danger-full-access
 * preset). DSH's approval service rejects requests before dispatch under this
 * policy, so a flare worker must honor full access itself instead of asking.
 */
function approvalPolicyIsNever(approval, agent) {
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
 * `danger-full-access` (approval policy `never`) auto-allows flagged actions,
 * matching the preset's no-prompts / full-access promise.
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
    // server was live must not carry over to a switched (possibly hostile) endpoint. The
    // global `allowUnsafe` config and `approvalPolicyIsNever` stay explicit overrides.
    const untrusted = endpointUntrusted?.() === true;
    if (allowUnsafeConfig) return { ok: true };
    if (!untrusted && isUnsafeAllowed(sessionId)) return { ok: true };
    if (!safetyEnabled) return { ok: true };
    const approval = ctx.get('approval');
    if (approvalPolicyIsNever(approval, agent)) return { ok: true };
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
      let outcome;
      try {
        outcome = await approval.request({
          agent,
          toolName: action.kind === 'shell_command' ? 'flare_shell' : 'flare_file_op',
          ...(callId === undefined ? {} : { callId }),
          // Aborting withdraws a pending question; without this an Esc during the
          // modal (or a `/btw` cancel) leaves the worker blocked until it is answered.
          ...(signal === undefined ? {} : { signal }),
          // The verdict is the modal's subtitle; the payload after ` · ` is the EXACT action,
          // split into preview rows by the TUI's Flare profile — the complete command (never
          // clipped at 180 characters, `\r`/`\n` intact) so the `v` inspect view shows what
          // the worker is actually asking to run and a raw `\r` is rendered visibly.
          reason: `${verdict.reason} · ${describeActionDetail(action)}`,
        });
      } catch (error) {
        return { ok: false, reason: `unsafe action denied (${verdict.reason}; approval error: ${error?.message ?? String(error)}) — ${describeAction(action)}` };
      }
      if (outcome === 'allowed-once') return { ok: true };
      return { ok: false, reason: `unsafe action denied (${verdict.reason}; approval ${outcome}) — ${describeAction(action)}` };
    });
  };
}
