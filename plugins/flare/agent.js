/** Flare Code agent profile plugin: system prompt and scout/audit/modify workers. */
import { importHostDsh } from './src/host-dsh.js';
import {
  DEFAULT_MAIN_SYSTEM_PROMPT,
  composeSystemPrompt,
  withProgressUpdates,
} from './src/system-prompt.js';

const [{ default: z }, { defineTool }] = await Promise.all([
  importHostDsh('@deepseek-ai/schemastery'),
  importHostDsh('@deepseek-ai/dsh-tools'),
]);
import { MAX_FORK_PROMPT_CHARS } from './src/catalog.js';
import { runWorker } from './src/worker.js';
import { captureBaseSnapshot, mergeModifyWorkspaces } from './src/merge.js';
import { createModifyBatcher, createModifyJoin } from './src/batch.js';
import { conflictNotice } from './src/conflicts.js';
import { SafetyScreener, createWorkerAuthorizer, DEFAULT_SAFE_THRESHOLD } from './src/safety.js';
import {
  addTouchedFiles,
  clearSessionState,
  getTrunkLeaf,
  pinContinuation,
} from './src/state.js';
import { appendWorkerRecord, createWorkerRecorder } from './src/worker-log.js';

export const name = 'flare-agent';
export const inject = ['flare', 'tools', 'systemPrompt'];

export const Config = z.object({
  /** Override for flare-code's DEFAULT_MAIN_SYSTEM_PROMPT. */
  systemPrompt: z.string().default(''),
  /** Append repository AGENTS.md guidance from the session working directory and its ancestors. */
  loadAgentsMd: z.boolean().default(true),
  /** Insert Freehand's "Progress updates" block into the trunk system prompt. */
  progressUpdates: z.boolean().default(true),
  /** Screen worker shell/external-file actions through /v1/systemone before execution. */
  safetyEnabled: z.boolean().default(true),
  /** Screen read-only worker actions too (off by default: a read never prompts for approval). */
  screenReadOnly: z.boolean().default(false),
  /** Auto-approve flagged actions (flare-code --allow-unsafe). */
  allowUnsafe: z.boolean().default(false),
  /** Automatic execution threshold for SystemOne safety probability. */
  safetyThreshold: z.number().default(DEFAULT_SAFE_THRESHOLD),
});

const TEXT_OUTPUT = {
  schema: { type: 'string' },
  render: (_args, value) => [{ type: 'text', text: value }],
};

function currentRepoRoot(ctx, session) {
  const workingDirectory = ctx.get('workingDirectory');
  if (workingDirectory !== undefined) {
    try {
      return workingDirectory.get(session);
    } catch {
      /* fall through */
    }
  }
  return session?.header?.cwd ?? process.cwd();
}

function lastAssistantContinuation(session) {
  const messages = session.deriveMessages();
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message.role !== 'assistant') continue;
    const response = message.source?.replayState?.response;
    if (response === null || typeof response !== 'object' || typeof response.continuationId !== 'string') {
      return undefined;
    }
    const calls = message.content
      .filter(block => block.type === 'tool-call')
      .map(block => ({
        id: block.id,
        name: block.name,
        arguments: block.arguments,
        continuationId: response.continuationId,
      }));
    return { continuationId: response.continuationId, calls };
  }
  return undefined;
}

function parseAssignment(kind, args) {
  const key = kind === 'modify' ? 'task' : 'question';
  const value = typeof args?.[key] === 'string' ? args[key].trim() : '';
  if (value.length === 0) throw new Error(`${kind} ${key} must not be empty`);
  if (value.length > MAX_FORK_PROMPT_CHARS) {
    throw new Error(`${kind} ${key} exceeds the ${MAX_FORK_PROMPT_CHARS}-character fork prompt limit`);
  }
  return value;
}

/** One signal that aborts when either the caller's signal or our own cancel controller fires. */
function linkSignals(signal, controller) {
  if (signal === undefined || signal === null) return controller.signal;
  if (typeof AbortSignal.any === 'function') return AbortSignal.any([signal, controller.signal]);
  if (signal.aborted) {
    controller.abort(signal.reason);
  } else {
    signal.addEventListener('abort', () => controller.abort(signal.reason), { once: true });
  }
  return controller.signal;
}

export function apply(ctx, config) {
  const workingDirectory = ctx.get('workingDirectory');
  const screener = new SafetyScreener({
    baseURL: ctx.get('flare')?.client?.baseURL ?? '',
    apiKey: ctx.get('flare')?.client?.apiKey,
    threshold: config.safetyThreshold,
  });

  // Parallel `modify` workers in one turn settle as a batch: one accepted worktree
  // is applied, several are merged, and only the last joiner waits for it, so a
  // batch never holds a scheduler slot for a sibling that cannot start yet.
  const modifyBatches = createModifyBatcher({
    apply: async (workspace, context, meta) => {
      // A parallel batch that flushes with one accepted sibling applies it straight to the
      // repository. Capture the pre-batch bytes/modes first, so a straggler that merges
      // later three-way merges against what the siblings all started from instead of the
      // already-edited file (which would let it overwrite the sibling with no conflict).
      if (meta?.baseSnapshot !== undefined) {
        await captureBaseSnapshot(context.repoRoot, [workspace], meta.baseSnapshot);
      }
      return workspace.applyToRepo();
    },
    merge: async (workspaces, context, meta) => {
      const merged = await mergeModifyWorkspaces(context.repoRoot, workspaces, {
        owners: meta?.owners,
        ...(meta?.baseSnapshot === undefined
          ? {}
          : { baseBytes: meta.baseSnapshot.bytes, baseModes: meta.baseSnapshot.modes }),
      });
      // Conflicts are attributed to the sibling whose change could not be applied.
      // The awaiting last joiner reports its own in its tool result; every other
      // conflict belongs to a sibling that already returned `success: true`, so it
      // is surfaced here instead of being lost.
      const notice = conflictNotice(merged?.conflicts, meta?.lastJoiner);
      if (notice !== undefined && typeof context?.sessionId === 'string' && context.sessionId.length > 0) {
        emitBatchNotice(context.sessionId, notice.message, notice.level);
      }
      return merged;
    },
    onApplied: (applied, context) => {
      addTouchedFiles(context.sessionId, applied?.modified_paths ?? []);
    },
    // A batch that settles with no awaiting sibling (turn end, session dispose, the
    // deadline) has to report its outcome: a silent failure here means an accepted
    // modify that never reached the repository.
    onLateSettled: (outcome, context) => {
      const sessionId = context?.sessionId;
      if (typeof sessionId !== 'string' || sessionId.length === 0) return;
      const missing = Number(outcome?.missing ?? 0);
      const paths = Array.isArray(outcome?.applied?.modified_paths) ? outcome.applied.modified_paths : [];
      let message;
      if (outcome?.error !== undefined) {
        const reason = outcome.error?.message ?? String(outcome.error);
        message = `modify batch failed${missing > 0 ? ` after ${missing} sibling(s) never reported` : ''}: ${reason}`;
        emitBatchNotice(sessionId, message, 'err');
        return;
      }
      if (paths.length === 0 && missing === 0) return;
      const detail = paths.length > 0 ? `: ${paths.join(', ')}` : '';
      message = missing > 0
        ? `modify batch settled after ${missing} sibling(s) never reported${detail}`
        : `modify batch settled${detail}`;
      emitBatchNotice(sessionId, message, missing > 0 ? 'warn' : 'dim');
    },
  });
  /**
   * A batch-level notice for the session: the TUI renders `phase: 'notice'` worker
   * progress as a transcript notice, so a late apply/failure is visible instead of
   * being discarded.
   */
  const emitBatchNotice = (sessionId, message, level = 'warn') => {
    try {
      ctx.get('flare')?.emitWorkerProgress?.({
        sessionId,
        callId: '',
        kind: 'modify',
        phase: 'notice',
        message,
        level,
      });
    } catch { /* a notice never interrupts a batch */ }
  };
  ctx.on('session/event', (session, event) => {
    const sessionId = session?.id;
    if (typeof sessionId !== 'string' || sessionId.length === 0) return;
    if (event?.type === 'tool/result') {
      // DSH records a `tool/result` for every call of the step, including the ones it
      // never dispatched (a denied approval, a policy refusal, an abort before
      // dispatch). Counting a `modify` sibling here means the batch settles as soon as
      // the step's last call does, instead of at turn end or the deadline. A worker
      // that ran has already joined before its result is recorded, so this is a no-op
      // for it.
      const callId = event.data?.message?.toolCallId ?? event.data?.message?.source?.callId;
      if (typeof callId !== 'string' || callId.length === 0) return;
      const anchor = lastAssistantContinuation(session);
      if (anchor === undefined) return;
      const modifyCalls = anchor.calls.filter(call => call.name === 'modify');
      if (modifyCalls.length < 2 || !modifyCalls.some(call => call.id === callId)) return;
      void modifyBatches.join({
        key: `${sessionId}:${anchor.continuationId}`,
        expected: modifyCalls.length,
        success: false,
        callId,
        context: { repoRoot: currentRepoRoot(ctx, session), sessionId },
      }).catch(() => {});
      return;
    }
    // Backstop: a turn that ends with modify siblings still counted settles its batch
    // there and then instead of holding it to the deadline.
    if (event?.type === 'turn/end') modifyBatches.flushPrefix(`${sessionId}:`);
  });
  // The next model request for a session waits for that session's batch to land, so
  // the model never reads the repository while a merge it was told about is running —
  // even when the sibling that completed the batch was one DSH refused to dispatch.
  ctx.on('agent/request', async ({ agent }, next) => {
    const sessionId = agent?.session?.id;
    if (typeof sessionId === 'string' && sessionId.length > 0) {
      await modifyBatches.whenSettled(`${sessionId}:`);
    }
    return next();
  }, { global: true });
  ctx.systemPrompt.section({
    name: 'flare:system-prompt',
    order: 0,
    complete: true,
    interpolate: false,
    text: ({ session }) => {
      const base = config.systemPrompt.trim().length > 0
        ? config.systemPrompt
        : DEFAULT_MAIN_SYSTEM_PROMPT;
      const prompt = config.progressUpdates === false ? base : withProgressUpdates(base);
      const repoRoot = session !== undefined && workingDirectory !== undefined
        ? workingDirectory.get(session)
        : (session?.header?.cwd ?? process.cwd());
      return composeSystemPrompt(prompt, repoRoot, config.loadAgentsMd);
    },
  });

  const registerWorkerTool = (kind, parameterName, description) => {
    ctx.tools.register(defineTool({
      name: kind,
      description,
      parameters: {
        [parameterName]: {
          type: 'string',
          required: true,
          description: `Concise 1-2 sentence mission (max ${MAX_FORK_PROMPT_CHARS} chars).`,
        },
      },
      output: TEXT_OUTPUT,
      isConcurrencySafe: () => true,
      execute: async (args, exec) => {
        const agent = exec.agent;
        if (agent === undefined) throw new Error(`flare ${kind} requires a live agent session`);
        const session = agent.session;
        const anchor = lastAssistantContinuation(session);
        if (anchor === undefined) {
          throw new Error(`flare ${kind} requires a Flare assistant continuation in the session transcript`);
        }
        // The worker's first round names this continuation as its parent, so pin it:
        // a trunk rebuild on another turn must not delete it under a running fork.
        const releaseContinuation = pinContinuation(anchor.continuationId);
        const expectedModify = kind === 'modify'
          ? Math.max(1, anchor.calls.filter(call => call.name === 'modify').length)
          : 1;
        const batchKey = `${session.id}:${anchor.continuationId}`;
        const batchContext = { repoRoot: currentRepoRoot(ctx, session), sessionId: session.id };
        // The sibling's identity: a batch merge attributes every conflict to the worker
        // whose change caused it, and names it by the task the model asked for.
        const owner = kind === 'modify'
          ? { callId: exec.callId, task: typeof args?.task === 'string' ? args.task.trim() : '' }
          : undefined;
        // Every dispatched modify worker is counted exactly once, however it ends —
        // see the catch below for the paths that fail before the worker reports.
        const joinModifyBatch = createModifyJoin({
          batcher: modifyBatches,
          key: batchKey,
          expected: expectedModify,
          context: batchContext,
          ...(owner === undefined ? {} : { owner }),
        });
        // Count this sibling at dispatch, not at the first report, and name its call id:
        // a batch whose sibling is known to be executing never starts its deadline (a
        // long-running modify worker must not time out under itself and land outside
        // the 3-way merge). A sibling DSH refuses to dispatch is counted from its
        // `tool/result` (see the session/event listener).
        if (kind === 'modify' && expectedModify > 1) {
          modifyBatches.arm({ key: batchKey, expected: expectedModify, context: batchContext, callId: exec.callId });
        }
        // One compact `plugin:flare/worker` record per call, whatever happens to it. The
        // worker reports its own summary through `onSummary` (awaited in `runWorker`'s
        // `finally`); the catch below covers anything that fails before the worker can
        // report, and `recorded` keeps it to exactly one record per call.
        const recorder = createWorkerRecorder({
          callId: exec.callId,
          kind,
          task: typeof args?.[parameterName] === 'string' ? args[parameterName] : '',
          startedAt: Date.now(),
        });
        let recorded = false;
        const record = async (meta) => {
          if (recorded) return;
          recorded = true;
          await appendWorkerRecord(session, recorder.finish(meta));
        };
        try {
          const assignment = parseAssignment(kind, args);
          const repoRoot = currentRepoRoot(ctx, session);
          const model = agent.model.current();
          const flare = ctx.get('flare');
          const capabilities = await flare.adapter.capabilities(exec.signal);
          const authorizer = createWorkerAuthorizer({
            ctx,
            agent,
            sessionId: session.id,
            capabilities,
            screener,
            config,
            callId: exec.callId,
            signal: exec.signal,
          });
          const result = await runWorker({
            service: ctx.get('flare'),
            kind,
            assignment,
            allTurnCalls: anchor.calls.length > 0
              ? anchor.calls
              : [{ id: exec.callId, name: kind, arguments: JSON.stringify(args), continuationId: anchor.continuationId }],
            activeCallId: exec.callId,
            repoRoot,
            signal: exec.signal,
            reasoningEffort: model?.reasoningEffort,
            sessionId: session.id,
            authorizer,
            onModifyResult: kind === 'modify' && expectedModify > 1
              ? (workspace, _diff, success) => joinModifyBatch(workspace, success)
              : undefined,
            onProgress: (event) => {
              recorder.onProgress(event);
              flare?.emitWorkerProgress?.({
                ...event,
                sessionId: session.id,
                callId: exec.callId,
                kind,
              });
            },
            onSummary: meta => record(meta),
          });
          // `runWorker` reports before it returns; this is only a safety net so a future
          // exit that forgets to cannot lose the record silently.
          await record({ outcome: 'failed', reason: 'worker ended without reporting an outcome', endedAt: Date.now() }).catch(() => {});
          return result;
        } catch (error) {
          await record({
            outcome: exec.signal?.aborted === true ? 'cancelled' : 'failed',
            reason: error instanceof Error ? error.message : String(error),
            endedAt: Date.now(),
          }).catch(() => {});
          // A sibling that failed before the worker could report (a bad assignment,
          // a capabilities failure, a rejection) still has to be counted, or the
          // batch would wait for it until the deadline. The handle is idempotent,
          // so this is a no-op when the worker already reported.
          if (kind === 'modify' && expectedModify > 1) {
            await joinModifyBatch(undefined, false).catch(() => {});
          }
          throw error;
        } finally {
          releaseContinuation();
        }
      },
    }));
  };

  registerWorkerTool(
    'scout',
    'question',
    'Dispatch a rapid, surgical read-only information-retrieval and synthesis scout (`read`, `shell`, `finish`; source tree mounted read-only) sharing your live KV prefix to retrieve specific facts and return actionable intelligence plus targeted pins. Batch independent questions into one parallel `scout` round, then delegate implementation to `modify` (leave prototyping, coding, and verification to `modify`).',
  );
  registerWorkerTool(
    'audit',
    'question',
    'Dispatch a targeted read-only code review or invariant audit (`read`, `shell`, `finish`; source tree mounted read-only) sharing your live KV prefix to audit named files, symbols, or stages against stated invariants and report structured `file:line` violations, root causes, and targeted pins without dumping whole files, editing, or prototyping. Ideal for parallel fan-out across independent subsystems or read-only review requests; do not chain `scout` -> `audit` -> `modify` on small self-contained edit tasks where `modify` can own the single pass directly.',
  );
  registerWorkerTool(
    'modify',
    'task',
    'Delegate an edit task to an autonomous builder in an isolated copy-on-write workspace (`read`, `edit`, `write`, `shell`, `finish`) with your full live context. Hand it the high-level objective and acceptance criteria (not line-by-line recipes); it reads every full file it needs, runs diagnostics/experiments, implements directly in the workspace, and verifies its changes. Keep each `modify` call a light, self-contained unit—one cohesive feature, fix, or small cluster of files—not a monolithic pass; run `modify` calls sequentially when their units share files, depend on each other\'s types, APIs, or outputs, or need `git commit` or build outputs preserved, and in parallel only when their edits are strictly file-disjoint and interface-independent. Treat its returned summary, diff, and verification results as authoritative—do not dispatch follow-up `scout` calls to re-read or re-verify its edits. On `success: true`, a single `modify` applies its accepted worktree as-is (including build caches, gitignored outputs, `.git/`, symlinks, and permissions); parallel `modify` calls in one turn 3-way merge eligible non-ignored source files only (discarding gitignored files, `.git/`, and build caches; overlapping edits emit conflict markers; never have parallel `modify` workers `git commit`). Failed or cancelled workers roll back atomically with 0 bytes written.',
  );

  const flareService = ctx.get('flare');
  if (flareService !== undefined && typeof flareService === 'object') {
    /** In-flight `/btw` runs, keyed by session + call id, so the user can cancel them (flare-code Esc). */
    const btwRuns = new Map();
    /** Run one read-only `/btw` side-question scout forked from the live trunk. */
    flareService.runBtw = async ({ agent, question, callId, signal }) => {
      if (agent === undefined) throw new Error('flare /btw requires a live agent session');
      const session = agent.session;
      const anchor = lastAssistantContinuation(session);
      if (anchor === undefined) {
        throw new Error('flare /btw requires a Flare assistant continuation in the session transcript (ask something first)');
      }
      const clean = String(question ?? '').trim();
      if (clean.length === 0) throw new Error('btw question must not be empty');
      if (clean.length > MAX_FORK_PROMPT_CHARS) {
        throw new Error(`btw question exceeds the ${MAX_FORK_PROMPT_CHARS}-character fork prompt limit`);
      }
      const repoRoot = currentRepoRoot(ctx, session);
      const model = agent.model.current();
      const controller = new AbortController();
      const runSignal = linkSignals(signal, controller);
      const key = `${session.id}\u0000${callId}`;
      btwRuns.set(key, { controller, sessionId: session.id, callId });
      // `/btw` forks from the same trunk continuation a worker does: pin it for the run.
      const releaseContinuation = pinContinuation(anchor.continuationId);
      // `/btw` leaves the same compact worker-log record as a worker tool call, so a
      // replayed session can show the side question too. Exactly one, however it ends.
      const recorder = createWorkerRecorder({
        callId: typeof callId === 'string' ? callId : '',
        kind: 'btw',
        task: clean,
        startedAt: Date.now(),
      });
      let recorded = false;
      const record = async (meta) => {
        if (recorded) return;
        recorded = true;
        await appendWorkerRecord(session, recorder.finish(meta));
      };
      try {
        const capabilities = await flareService.adapter.capabilities(runSignal);
        const authorizer = createWorkerAuthorizer({
          ctx,
          agent,
          sessionId: session.id,
          capabilities,
          screener,
          config,
          callId,
          signal: runSignal,
          // `/btw` runs with no turn open, so a flagged action can never be
          // prompted; it is allowed outright after screening instead.
          allowIdleTurn: true,
        });
        const output = await runWorker({
          service: flareService,
          kind: 'btw',
          assignment: clean,
          allTurnCalls: anchor.calls,
          parentContinuationId: anchor.continuationId,
          activeCallId: callId,
          repoRoot,
          signal: runSignal,
          reasoningEffort: model?.reasoningEffort,
          sessionId: session.id,
          authorizer,
          onProgress: (event) => {
            recorder.onProgress(event);
            flareService.emitWorkerProgress?.({
              ...event,
              sessionId: session.id,
              callId,
              kind: 'btw',
            });
          },
          onSummary: meta => record(meta),
        });
        // A cancelled run resolves with the worker's "cancelled" summary; surface it as a cancel.
        if (runSignal.aborted) throw new Error('btw cancelled');
        // `runWorker` reports before it returns: a safety net only.
        await record({ outcome: 'failed', reason: 'btw ended without reporting an outcome', endedAt: Date.now() }).catch(() => {});
        return { output };
      } catch (error) {
        const cancelled = runSignal.aborted;
        await record({
          outcome: cancelled ? 'cancelled' : 'failed',
          reason: cancelled ? 'cancelled' : (error instanceof Error ? error.message : String(error)),
          endedAt: Date.now(),
        }).catch(() => {});
        if (cancelled) throw new Error('btw cancelled');
        throw error;
      } finally {
        btwRuns.delete(key);
        releaseContinuation();
      }
    };
    /**
     * Abort in-flight `/btw` runs: every one in the session, or the single `callId`.
     * @param {{ sessionId?: string, callId?: string }} [options]
     */
    flareService.cancelBtw = ({ sessionId, callId } = {}) => {
      let cancelled = 0;
      for (const run of [...btwRuns.values()]) {
        if (sessionId !== undefined && run.sessionId !== sessionId) continue;
        if (callId !== undefined && run.callId !== callId) continue;
        if (run.controller.signal.aborted) continue;
        run.controller.abort(new Error('btw cancelled'));
        cancelled += 1;
      }
      return { cancelled };
    };
  }

  ctx.on('agent/disposed', ({ agent }) => {
    const sessionId = agent.session.id;
    // A batch that never saw all its siblings would otherwise wait for the
    // deadline; flush what was accepted for this session now.
    modifyBatches.dispose(`${sessionId}:`);
    // Retire the session's residual trunk leaf when asked to (`llm-flare.retireTrunkOnSessionClose`,
    // off by default like flare-code: keeping the leaf lets a resumed session reuse the
    // continuation instead of paying one full re-prefill via the `not_found` rebuild path).
    // A fork still pinning the id defers the delete until it ends.
    const adapter = ctx.get('flare')?.adapter;
    const leaf = getTrunkLeaf(sessionId);
    if (leaf !== undefined
      && adapter?.config?.retireTrunkOnSessionClose === true
      && typeof adapter?.retireContinuation === 'function') {
      adapter.retireContinuation(leaf);
    }
    clearSessionState(sessionId);
  });
}
