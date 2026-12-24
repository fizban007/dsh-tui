/** Flare 85% context-anchor compaction backend for DSH. */
import { importHostDsh } from './src/host-dsh.js';
import { LoopGuard } from './src/loop-guard.js';

const [{ BasicCompactionEngine }, { toolPairingBalancedAfter, toolPairingBalancedBefore }] = await Promise.all([
  importHostDsh('@deepseek-ai/dsh-compaction-basic'),
  importHostDsh('@deepseek-ai/dsh-compaction'),
]);
import {
  allowedToolChoice,
  buildCompactionPrompt,
  buildCompactionSchema,
  formatCompactionHandoff,
  strictToolsEnabled,
} from './src/catalog.js';
import { getPromptTokens, getTouchedFiles, pinContinuation, recordPromptTokens } from './src/state.js';

function lastAssistantContinuation(session) {
  const messages = session.deriveMessages();
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message.role !== 'assistant') continue;
    const response = message.source?.replayState?.response;
    if (response !== null && typeof response === 'object' && typeof response.continuationId === 'string') {
      return response.continuationId;
    }
    return undefined;
  }
  return undefined;
}

/**
 * Whether a compaction stream failure means the parent continuation is not usable
 * (`NOT_FOUND` / `FAILED_PRECONDITION`) — in which case ordinary basic compaction can still
 * do the job.
 *
 * The Flare protocol reports the lowercase string form through `event.error.code`, while a
 * gRPC `ServiceError` carries the numeric status (5 = `NOT_FOUND`, 9 = `FAILED_PRECONDITION`)
 * and some paths pass the uppercase enum name — so all three shapes are recognised.
 */
export function isContinuationUnavailableError(error) {
  const code = error?.code;
  if (typeof code === 'number') return code === 5 || code === 9;
  if (typeof code === 'string') {
    const normalized = code.trim().toLowerCase();
    return normalized === 'not_found' || normalized === 'failed_precondition';
  }
  return false;
}

export class FlareCompactionEngine extends BasicCompactionEngine {
  static inject = ['flare', 'llm', 'tokenMeter', 'sessions', 'sessionProjections'];
  static Config = BasicCompactionEngine.Config;

  constructor(ctx, config = {}) {
    super(ctx, config);
  }

  async compactIfNeeded(agent, trigger, signal) {
    if (trigger === 'context-overflow') return super.compactIfNeeded(agent, trigger, signal);
    const session = agent.session;
    let tracked = getPromptTokens(session.id);
    if (tracked === undefined) {
      const messages = session.deriveMessages();
      for (let index = messages.length - 1; index >= 0; index -= 1) {
        const message = messages[index];
        if (message.role !== 'assistant') continue;
        const response = message.source?.replayState?.response;
        if (response !== null && typeof response === 'object'
          && typeof response.promptTokens === 'number'
          && Number.isFinite(response.promptTokens)) {
          const flare = this.ctx.get('flare');
          const capabilities = flare === undefined ? undefined : await flare.adapter.capabilities(signal);
          tracked = {
            promptTokens: response.promptTokens,
            maxModelLen: Number(capabilities?.max_model_len ?? 0),
          };
        }
        break;
      }
    }
    if (tracked === undefined || tracked.maxModelLen <= 0) return null;
    const ratio = tracked.promptTokens / tracked.maxModelLen;
    if (ratio < this.config.thresholdRatio) return null;
    const nodes = session.surface.nodes;
    if (nodes.length === 0) return null;
    const head = session.eventAt(nodes[0]);
    let startIdx = head?.type === 'system/message' ? 1 : 0;
    let endIdx = nodes.length - 1;
    while (endIdx > startIdx && !toolPairingBalancedAfter(session, nodes[endIdx])) endIdx -= 1;
    if (endIdx < startIdx) return null;
    if (!toolPairingBalancedBefore(session, nodes[startIdx])) return null;
    const result = await this.compactRegion(nodes[startIdx], nodes[endIdx], agent, signal);
    const measured = this.ctx.tokenMeter.measure(session);
    recordPromptTokens(session.id, measured.totalTokens, tracked.maxModelLen);
    return result;
  }

  async summarize(input, agent, signal) {
    const flare = this.ctx.get('flare');
    if (flare === undefined) return super.summarize(input, agent, signal);
    const session = agent.session;
    const parentContinuationId = lastAssistantContinuation(session);
    if (parentContinuationId === undefined) return super.summarize(input, agent, signal);
    let capabilities;
    try {
      capabilities = await flare.adapter.capabilities(signal);
    } catch {
      return super.summarize(input, agent, signal);
    }
    const touched = getTouchedFiles(session.id);
    const schemaJson = buildCompactionSchema(touched);
    const prompt = buildCompactionPrompt(schemaJson);
    const model = agent.model?.current?.();
    const start = {
      parent_continuation_id: parentContinuationId,
      delta_messages: [{ role: 'ROLE_USER', parts: [{ text: prompt }] }],
      tools: [],
      parallel_tool_calls: false,
      require_exact_prefix: false,
      ephemeral_prefix_cache: true,
    };
    if (model?.reasoningEffort !== undefined) start.reasoning_effort = String(model.reasoningEffort);
    if (strictToolsEnabled(capabilities)) {
      start.tool_choice = allowedToolChoice([], false);
      start.answer_constraint = { json_schema: schemaJson };
    }
    const loopGuard = new LoopGuard();
    let text = '';
    let completed;
    let compactionContinuationId;
    // The compaction fork names the trunk continuation as its parent: pin it for the
    // run so a concurrent supersession cannot delete it mid-compaction.
    const releaseContinuation = pinContinuation(parentContinuationId);
    try {
      for await (const event of flare.client.sessionTurn(start, signal)) {
        if (event.reasoning_delta) {
          const detection = loopGuard.pushReasoning(event.reasoning_delta.text ?? '');
          if (detection !== undefined) throw new Error(`compaction loop: ${detection.reason}`);
        } else if (event.text_delta) {
          text += event.text_delta.text ?? '';
          const detection = loopGuard.pushText(event.text_delta.text ?? '');
          if (detection !== undefined) throw new Error(`compaction loop: ${detection.reason}`);
        } else if (event.error) {
          // The stream's error code rides on the thrown error (`Object.assign` keeps it
          // typed for `checkJs`); `isContinuationUnavailableError` decides the fallback.
          throw Object.assign(new Error(`Flare compaction failed (${event.error.code}): ${event.error.message}`), {
            code: event.error.code,
          });
        } else if (event.completed) {
          completed = event.completed;
          compactionContinuationId = event.completed.continuation?.continuation_id;
          break;
        }
      }
    } catch (error) {
      if (isContinuationUnavailableError(error)) {
        return super.summarize(input, agent, signal);
      }
      throw error;
    } finally {
      if (compactionContinuationId !== undefined && compactionContinuationId !== parentContinuationId) {
        flare.client.deleteContinuation(compactionContinuationId).catch(() => {});
      }
      releaseContinuation();
    }
    if (completed === undefined && compactionContinuationId === undefined) {
      return super.summarize(input, agent, signal);
    }
    const handoff = formatCompactionHandoff(text, touched);
    return {
      summary: [{ type: 'text', text: handoff }],
      rawOutput: [{ type: 'text', text }],
      provider: model?.provider ?? 'flare',
      model: model?.model ?? 'local-model',
      maxTokens: this.config.maxTokens,
    };
  }
}

export default FlareCompactionEngine;
