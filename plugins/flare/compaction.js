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
  parseCompactionPayload,
  strictToolsEnabled,
  unwrapCompactionAnswer,
} from './src/catalog.js';
import { getPromptTokens, getTouchedFiles, pinContinuation, recordPromptTokens } from './src/state.js';
import {
  DEFAULT_COMPACTION_THRESHOLD,
  validateCompactionThreshold,
} from './src/compaction-threshold.js';

export {
  MAX_COMPACTION_THRESHOLD,
  MIN_COMPACTION_THRESHOLD,
  validateCompactionThreshold,
} from './src/compaction-threshold.js';

/**
 * The continuation the newest assistant message ended on, for forking the compaction
 * run from the trunk. A response minted by a different endpoint than the active one
 * (`/servers` switched since) is not a usable parent: its id only exists on the old
 * server. Older replay states predate the `baseURL` field and are trusted as before.
 */
function lastAssistantContinuation(session, currentBaseURL) {
  const messages = session.deriveMessages();
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message.role !== 'assistant') continue;
    const response = message.source?.replayState?.response;
    if (response !== null && typeof response === 'object' && typeof response.continuationId === 'string') {
      if (typeof response.baseURL === 'string'
        && typeof currentBaseURL === 'string' && currentBaseURL.length > 0
        && response.baseURL !== currentBaseURL) {
        return undefined;
      }
      return response.continuationId;
    }
    return undefined;
  }
  return undefined;
}

/** DSH message roles → the Flare wire role names (the adapter's own mapping). */
const WIRE_ROLE = { user: 'ROLE_USER', assistant: 'ROLE_ASSISTANT', tool: 'ROLE_TOOL', system: 'ROLE_SYSTEM' };

/**
 * The messages the selected compaction span carries AFTER the assistant message its trunk
 * continuation ends on — a tool result that followed the assistant's `scout` call, a later
 * user message, and so on.
 *
 * The Flare continuation resumes after the assistant message that ended the trunk turn, so
 * those trailing messages are not part of the parent prefix: they have to ride in
 * `delta_messages` or the server summarizes a span whose tail it never saw while the
 * checkpoint replaces all of it (review F12).
 *
 * `undefined` means the span cannot be aligned with the continuation at all (the anchor is
 * not in `input.messages`, or a later assistant turn stands between them) — the caller then
 * summarizes the selected messages through the basic path. An absent/empty
 * `input.messages` (older callers) contributes no suffix.
 *
 * @param {any} input
 * @param {string} parentContinuationId
 * @returns {Array<Record<string, any>> | undefined}
 */
function spanSuffixAfterContinuation(input, parentContinuationId) {
  const messages = Array.isArray(input?.messages) ? input.messages : undefined;
  if (messages === undefined) return [];
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message?.role !== 'assistant') continue;
    const continuationId = message.source?.replayState?.response?.continuationId;
    if (continuationId !== parentContinuationId) return undefined;
    return messages.slice(index + 1);
  }
  return undefined;
}

/**
 * DSH messages as Flare wire messages, for the suffix a compaction delta appends after the
 * parent prefix: `tool` results (with the tool name recovered from a preceding `tool-call`
 * block), text, reasoning and tool-call blocks. Attachments are named in place — the
 * compaction request carries no image attachments.
 *
 * @param {ReadonlyArray<Record<string, any>>} messages the suffix to map
 * @param {ReadonlyArray<Record<string, any>>} span the whole selected span: the tool-call
 *   block naming a tool result's tool lives BEFORE the assistant continuation, so the name
 *   lookup needs the span, not just the suffix
 * @returns {Array<Record<string, any>>}
 */
function wireSpanMessages(messages, span = messages) {
  const toolNames = new Map();
  for (const message of span) {
    for (const block of Array.isArray(message?.content) ? message.content : []) {
      if (block?.type === 'tool-call' && typeof block.id === 'string') toolNames.set(block.id, String(block.name ?? ''));
    }
  }
  const mapped = [];
  for (const message of messages) {
    const blocks = Array.isArray(message?.content) ? message.content : [];
    if (message?.role === 'tool') {
      const callId = typeof message.toolCallId === 'string'
        ? message.toolCallId
        : (typeof message.source?.callId === 'string' ? message.source.callId : '');
      const texts = [];
      for (const block of blocks) {
        if (block?.type === 'text') texts.push(String(block.text ?? ''));
        else if (block?.type === 'image') texts.push('[image]');
        else if (block?.type === 'file') texts.push(`[file: ${block.attachment?.name ?? 'attachment'}]`);
      }
      mapped.push({
        role: 'ROLE_TOOL',
        parts: [{
          tool_result: {
            id: callId,
            name: toolNames.get(callId) ?? '',
            content: texts.join('\n'),
            is_error: message.isError === true,
            image_urls: [],
          },
        }],
      });
      continue;
    }
    const parts = [];
    for (const block of blocks) {
      if (block?.type === 'text') parts.push({ text: String(block.text ?? '') });
      else if (block?.type === 'reasoning') parts.push({ reasoning: String(block.text ?? '') });
      else if (block?.type === 'tool-call') {
        parts.push({
          tool_call: {
            id: String(block.id ?? ''),
            name: String(block.name ?? ''),
            arguments_json: typeof block.arguments === 'string' ? block.arguments : JSON.stringify(block.arguments ?? {}),
          },
        });
      } else if (block?.type === 'image') parts.push({ text: '[image]' });
      else if (block?.type === 'file') parts.push({ text: `[file: ${block.attachment?.name ?? 'attachment'}]` });
    }
    if (parts.length === 0) parts.push({ text: '' });
    mapped.push({ role: WIRE_ROLE[message?.role] ?? 'ROLE_USER', parts });
  }
  return mapped;
}

/**
 * The compaction turn's finish reasons that mean the model answered in full. An absent
 * reason is accepted (older servers omit it); anything else — `length`, `max_tokens`,
 * `content_filter`, an error — means the text is a fragment.
 */
const COMPACTION_FINISHED_REASONS = new Set(['', 'stop', 'end_turn', 'completed']);

/**
 * Why a Flare compaction response is not a usable summary, or `undefined` when it is.
 *
 * Three ways a "successful" stream is still no summary (review F13):
 * - a finish reason that names a truncated or failed turn (`length`, `max_tokens`, …);
 * - no output text at all;
 * - text that is not the required handoff JSON (`goal`, `completed_edits`, `open_issues`,
 *   `touched_files`) — a prose fragment or an empty answer must not replace the active
 *   history with a bare `Compacted session context:` line.
 *
 * The schema check is the strict one `parseCompactionPayload` performs (re-audit H12): a
 * handoff whose goal is blank, whose list items are not non-blank strings, or whose
 * `touched_files` cite a path the session never touched is not a summary either — it would
 * replace live history with an empty or fabricated handoff.
 *
 * @param {any} completed the stream's `completed` event
 * @param {unknown} raw the accumulated output text
 * @param {Iterable<string>} [touchedFiles] the paths the session touched, so citations are checked
 * @returns {string | undefined}
 */
export function compactionRejectionReason(completed, raw, touchedFiles = undefined) {
  const finish = typeof completed?.finish_reason === 'string' ? completed.finish_reason.trim().toLowerCase() : '';
  if (!COMPACTION_FINISHED_REASONS.has(finish)) {
    return `finish_reason ${JSON.stringify(finish)} is not a completed turn`;
  }
  const text = String(raw ?? '').trim();
  if (text.length === 0) return 'the compaction answer was empty';
  // The same wrapper stripping the basic-fallback check applies (Round-4 T08): a fenced or
  // labelled answer is still a structured handoff attempt and is parsed as one.
  if (parseCompactionPayload(unwrapSummary(text), touchedFiles) === undefined) {
    return 'the compaction answer does not match the required handoff schema';
  }
  return undefined;
}

/**
 * The text a summary result carries: every `text` block of its `summary`, joined.
 *
 * The basic compaction engine answers `{ summary: ContentBlock[], provider, model, … }`,
 * and the text blocks are what the transaction persists as the replacement context.
 */
function summaryText(result) {
  const blocks = Array.isArray(result?.summary) ? result.summary : [];
  const parts = [];
  for (const block of blocks) {
    if (block !== null && typeof block === 'object' && block.type === 'text') parts.push(String(block.text ?? ''));
  }
  return parts.join('\n');
}

/**
 * Strip the wrapper layers a compaction answer may carry — a Markdown fence in any language
 * tag and any case (```` ```JSON ````, ```` ```json ````, ```` ``` ````), and the
 * `Compacted session context:` label line — until nothing is left to strip (Round-4 T08).
 *
 * The same normalisation the catalog applies to a payload it parses or formats (Round-5
 * U24), so an answer is classified, validated and formatted as the same thing.
 */
function unwrapSummary(text) {
  return unwrapCompactionAnswer(text);
}

/** Fence languages that claim the fenced body is JSON. */
const JSON_FENCE_LANGUAGES = new Set(['json', 'jsonc', 'json5', 'ndjson', 'jsonl']);

/**
 * The body of a JSON-tagged Markdown fence anywhere in `text`, or `undefined` when the text
 * holds none (Round-5 U07).
 *
 * A blank handoff fenced behind an introductory sentence — `Here is the summary:` followed
 * by a ```` ```json ```` block — was read as prose because only a fence at the very start of
 * the answer counted; its body is the structured answer that has to satisfy the schema.
 *
 * @param {string} text
 * @returns {string | undefined}
 */
function jsonFencedBody(text) {
  const open = /(?:`{3,}|~{3,})[ \t]*([A-Za-z0-9_+.-]*)[ \t]*\r?\n/.exec(text);
  if (open === null || !JSON_FENCE_LANGUAGES.has(String(open[1] ?? '').toLowerCase())) return undefined;
  const rest = text.slice(open.index + open[0].length);
  const close = /(?:`{3,}|~{3,})/.exec(rest);
  return (close === null ? rest : rest.slice(0, close.index)).trim();
}

/**
 * A leading JSON array literal: `[` then a JSON value start — a quoted string, a number, an
 * object, a nested array, a keyword — or the closing `]` (Round-5 U20).
 *
 * A bracketed prose label (`[parser] Fixed the lexer.`) and a Markdown link (`[text](url)`)
 * start with a bare word instead, so they stay prose rather than being rejected as a broken
 * array.
 */
const JSON_ARRAY_START = /^\[\s*(?:[\]"{[]|-?[0-9]|true\b|false\b|null\b)/;

/** Whether one trimmed line opens a JSON value: an object, a real array literal, or `null`. */
function opensJsonValue(line) {
  if (line.startsWith('{')) return true;
  if (line === 'null') return true;
  return JSON_ARRAY_START.test(line);
}

/**
 * The JSON body a compaction answer carries, or `undefined` when the answer is prose
 * (Round-4 T08, Round-5 U07/U20).
 *
 * A structured handoff attempt is a JSON-tagged fence anywhere in the text, or a line that
 * opens a JSON value — a truncated `{"goal":"` included — together with everything after it.
 * A blank payload introduced by a prose line, a bare `null` and an actual array literal are
 * therefore all recognised and held to the strict schema, while bracket-prefixed prose and
 * Markdown links stay prose.
 *
 * @param {string} text
 * @returns {string | undefined}
 */
function jsonBody(text) {
  const fenced = jsonFencedBody(text);
  if (fenced !== undefined) return fenced;
  const lines = text.split('\n');
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index].trim();
    if (line.length === 0) continue;
    if (opensJsonValue(line)) return lines.slice(index).join('\n').trim();
  }
  return undefined;
}

/** The handoff labels a summary may print, with or without a colon (Round-5 U07). */
const HANDOFF_LABEL_PREFIX = /^(?:Compacted\s+session\s+context:|(?:Goal|Completed\s+edits|Open\s+issues|Touched\s+files):?)\s*/i;

/** Bold / italic / inline-code emphasis around a label (`**Goal:**`, `_Open issues:_`). */
const EMPHASIS_WRAPPER = /^[*_`]+|[*_`]+$/g;

/** A generic heading that names the document rather than saying anything in it. */
const GENERIC_HEADING = /^(?:compacted\s+session\s+context|(?:session\s+|compaction\s+|conversation\s+)?summary|handoff)$/i;

/** A Markdown heading marker, a bullet / numbered-list marker, and a horizontal rule. */
const HEADING_MARKUP = /^#{1,6}\s*/;
const BULLET_MARKUP = /^(?:[-*+](?:\s+|$)|\d+[.)](?:\s+|$))/;
const HORIZONTAL_RULE = /^(?:-{3,}|\*{3,}|_{3,})$/;

/**
 * The content lines of a summary once handoff labels, heading markup, emphasis wrappers,
 * bullet markers and horizontal rules are stripped (Round-3 R09, Round-4 T08, Round-5 U07).
 *
 * A heading-only Markdown skeleton — `## Goal:` / `## Completed edits:` / `## Open issues:` /
 * `## Touched files:`, with or without colons, bold or plain — leaves nothing here, so it is
 * boilerplate rather than a summary, while real prose (in bullets, under headings, or bare)
 * keeps its text.
 */
function summaryResidue(text) {
  const lines = [];
  for (const raw of text.split('\n')) {
    let line = raw.trim();
    for (let pass = 0; pass < 3; pass += 1) {
      const before = line;
      line = line.replace(HEADING_MARKUP, '').trim();
      line = line.replace(BULLET_MARKUP, '').trim();
      line = line.replace(EMPHASIS_WRAPPER, '').trim();
      line = line.replace(HANDOFF_LABEL_PREFIX, '').trim();
      if (line === before) break;
    }
    if (line.length === 0) continue;
    if (HORIZONTAL_RULE.test(line)) continue;
    if (GENERIC_HEADING.test(line)) continue;
    lines.push(line);
  }
  return lines;
}

/**
 * Why a basic-compaction result is not a usable summary, or `undefined` when it is
 * (Round-3 R09, Round-4 T08).
 *
 * The Flare answer was already gated by {@link compactionRejectionReason}; the basic
 * fallback's own output was returned unchecked, so a basic model that echoed the rejected
 * handoff JSON (`{"goal":" ","completed_edits":[],"open_issues":[],"touched_files":[]}`),
 * answered with whitespace, or printed only the handoff boilerplate
 * (`Compacted session context:\nGoal: \n`) still replaced thousands of tokens of live
 * history. The same rule applies to whatever the fallback produced, after the wrapper the
 * answer arrived in — a Markdown fence in any case (```` ```JSON ````), the
 * `Compacted session context:` label — is stripped:
 * - no text at all, or only whitespace: nothing was summarized;
 * - JSON-shaped text — an object or a real array literal (a truncated `{"goal":"` included), a
 *   bare `null`, or anything in a json-tagged fence anywhere in the answer, even behind an
 *   introductory sentence (Round-5 U07): a structured handoff attempt, usable only when
 *   `parseCompactionPayload` accepts it — an array, a fragment, an extra key or a blank goal
 *   is a schema violation. Bracket-prefixed prose (`[parser] Fixed the lexer.`) and Markdown
 *   links (`[text](url)`) stay prose (Round-5 U20);
 * - text whose content is nothing but handoff labels — with or without a colon (Round-5 U07) —
 *   generic headings, horizontal rules and their markup: the formatter's empty shell, or a
 *   heading-only Markdown skeleton, so no summary at all.
 *
 * Valid basic prose is kept as-is.
 *
 * @param {any} result the basic summarizer's result
 * @param {Iterable<string>} [touchedFiles] the paths the session touched, for citation checks
 * @returns {string | undefined}
 */
export function basicSummaryRejectionReason(result, touchedFiles = undefined) {
  const raw = summaryText(result);
  const trimmed = raw.trim();
  if (trimmed.length === 0) return 'the summary was empty';
  const core = unwrapSummary(trimmed);
  const json = jsonBody(trimmed);
  if (json !== undefined) {
    if (parseCompactionPayload(json, touchedFiles) === undefined) {
      return 'the summary is not a valid handoff payload';
    }
    return undefined;
  }
  if (core.length === 0) return 'the summary carried only handoff boilerplate';
  if (summaryResidue(core).length === 0) return 'the summary carried only handoff boilerplate';
  return undefined;
}

/** gRPC statuses that mean the continuation itself is gone (5 = NOT_FOUND, 9 = FAILED_PRECONDITION). */
const UNAVAILABLE_GRPC_CODES = new Set([5, 9]);
/** The protocol's lowercase string form and the uppercase enum name both normalise to these. */
const UNAVAILABLE_CODE_NAMES = new Set(['not_found', 'failed_precondition']);
/** How deep a `cause` chain is walked: `client.js` wraps a gRPC failure once, the rest is slack. */
const MAX_CAUSE_DEPTH = 8;

/** Whether one error link carries an unavailable-continuation status. */
function hasUnavailableCode(value) {
  if (value === null || value === undefined) return false;
  // `client.js` marks a wrapped gRPC failure rebuildable exactly for the two statuses that
  // mean the parent continuation is unusable, so the flag alone is enough.
  if (value.rebuildable === true) return true;
  const code = value.code;
  if (typeof code === 'number') return UNAVAILABLE_GRPC_CODES.has(code);
  if (typeof code === 'string') return UNAVAILABLE_CODE_NAMES.has(code.trim().toLowerCase());
  return false;
}

/**
 * Whether a compaction stream failure means the parent continuation is not usable
 * (`NOT_FOUND` / `FAILED_PRECONDITION`) — in which case ordinary basic compaction can still
 * do the job.
 *
 * Three shapes reach this: the Flare protocol's lowercase string through `event.error.code`,
 * a gRPC `ServiceError` with the numeric status (5 = `NOT_FOUND`, 9 = `FAILED_PRECONDITION`)
 * or its uppercase enum name, and — the shape that actually happens in practice, because
 * `src/client.js` wraps every gRPC failure — `{ code: 'TRANSPORT', cause: { code: 5 } }`,
 * with the real status on the `cause` chain (and `rebuildable: true` beside it). Every link
 * of the chain is inspected, so the wrapped form is recognised instead of rethrown.
 */
export function isContinuationUnavailableError(error) {
  const seen = new Set();
  let current = error;
  for (let depth = 0; depth < MAX_CAUSE_DEPTH; depth += 1) {
    if (current === null || typeof current !== 'object') return false;
    if (seen.has(current)) return false;
    seen.add(current);
    if (hasUnavailableCode(current)) return true;
    current = current.cause;
  }
  return false;
}

export class FlareCompactionEngine extends BasicCompactionEngine {
  static inject = ['flare', 'llm', 'tokenMeter', 'sessions', 'sessionProjections'];
  static Config = BasicCompactionEngine.Config;

  constructor(ctx, config = {}) {
    super(ctx, config);
  }

  /** Current context-window fraction at which automatic Flare compaction triggers. */
  getCompactionThreshold() {
    const ratio = Number(this.config?.thresholdRatio);
    return Number.isFinite(ratio) ? ratio : DEFAULT_COMPACTION_THRESHOLD;
  }

  /**
   * Update the live threshold used by every subsequent automatic compaction check.
   * Strictly validates the 0.50–0.95 range and returns the applied ratio.
   *
   * @param {unknown} ratio
   * @returns {number}
   */
  setCompactionThreshold(ratio) {
    const next = validateCompactionThreshold(ratio);
    this.config = { ...(this.config ?? {}), thresholdRatio: next };
    return next;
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

  /**
   * The basic compaction path, with its own result validated (Round-3 R09).
   *
   * The Flare answer is gated by {@link compactionRejectionReason}, but the basic
   * summarizer's output used to be returned unchecked: a basic model that echoed the
   * rejected handoff JSON, answered with whitespace or printed only the handoff labels
   * still replaced the live history. {@link basicSummaryRejectionReason} applies the same
   * usefulness rule to whatever came back; when the basic path is unusable too the error
   * propagates, the compaction transaction fails, and the active context stays in place.
   *
   * @param {any} input the selected span
   * @param {any} agent
   * @param {AbortSignal} [signal]
   * @param {Iterable<string>} [touched] the paths the session touched, for citation checks
   * @returns {Promise<any>} the basic summarizer's result
   */
  async basicSummary(input, agent, signal, touched = undefined) {
    const result = await super.summarize(input, agent, signal);
    const rejection = basicSummaryRejectionReason(result, touched);
    if (rejection !== undefined) {
      throw new Error(`compaction: basic summary rejected (${rejection}) — keeping the active history`);
    }
    return result;
  }

  async summarize(input, agent, signal) {
    const flare = this.ctx.get('flare');
    const touched = getTouchedFiles(agent.session.id);
    if (flare === undefined) return this.basicSummary(input, agent, signal, touched);
    const session = agent.session;
    const parentContinuationId = lastAssistantContinuation(session, flare.client?.baseURL);
    if (parentContinuationId === undefined) return this.basicSummary(input, agent, signal, touched);
    let capabilities;
    try {
      capabilities = await flare.adapter.capabilities(signal);
    } catch {
      return this.basicSummary(input, agent, signal, touched);
    }
    const schemaJson = buildCompactionSchema(touched);
    const prompt = buildCompactionPrompt(schemaJson);
    const model = agent.model?.current?.();
    // The continuation's parent prefix ends on the assistant message that ended the trunk
    // turn. Anything the selected span carries AFTER that message (a tool result for the
    // assistant's `scout`/`modify` call, a later user turn) is not in the parent prefix, so
    // it rides in the delta ahead of the summary prompt — otherwise the checkpoint replaces
    // messages the server was never shown (review F12). A span that cannot be aligned with
    // the continuation at all is summarized through the basic path instead.
    const spanSuffix = spanSuffixAfterContinuation(input, parentContinuationId);
    if (spanSuffix === undefined) return this.basicSummary(input, agent, signal, touched);
    const start = {
      parent_continuation_id: parentContinuationId,
      delta_messages: [
        ...wireSpanMessages(spanSuffix, Array.isArray(input?.messages) ? input.messages : spanSuffix),
        { role: 'ROLE_USER', parts: [{ text: prompt }] },
      ],
      tools: [],
      parallel_tool_calls: false,
      require_exact_prefix: false,
      ephemeral_prefix_cache: true,
    };
    // The generation budget the profile configured for compaction (review F17): without it
    // the server applies its own default instead of `maxTokens` (8,192 from the profile patch).
    const maxTokens = Number(this.config?.maxTokens);
    if (Number.isFinite(maxTokens) && maxTokens > 0) start.max_output_tokens = Math.trunc(maxTokens);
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
        return this.basicSummary(input, agent, signal, touched);
      }
      throw error;
    } finally {
      if (compactionContinuationId !== undefined && compactionContinuationId !== parentContinuationId) {
        // The summary fork is ephemeral (`ephemeral_prefix_cache: true`): evict its own
        // VRAM checkpoints strictly beyond the pinned trunk parent, keeping the shared
        // trunk prefix warm for the continuation that replaces the compacted history.
        flare.client.deleteContinuation(compactionContinuationId, undefined, {
          evictPrefixCache: true,
          ...(typeof parentContinuationId === 'string' && parentContinuationId.length > 0
            ? { evictStopContinuationId: parentContinuationId }
            : {}),
        }).catch(() => {});
      }
      releaseContinuation();
    }
    if (completed === undefined && compactionContinuationId === undefined) {
      return this.basicSummary(input, agent, signal, touched);
    }
    // A stream that "completed" is still no summary when the turn was cut short, produced no
    // text, or answered outside the handoff schema: replacing the active history with a bare
    // `Compacted session context:` line hides the selected span from every later request
    // (review F13). Summarize through the basic path instead — whose own result is validated
    // by {@link basicSummary} (Round-3 R09), so a basic model that echoes this rejected JSON
    // cannot persist it either; when that fails too the error propagates and the caller
    // keeps the history it has.
    const rejection = compactionRejectionReason(completed, text, touched);
    if (rejection !== undefined) {
      try {
        this.ctx?.logger?.info?.(`compaction: Flare summary rejected (${rejection}) — falling back to basic compaction`);
      } catch { /* logging never decides a compaction */ }
      return this.basicSummary(input, agent, signal, touched);
    }
    // The validated answer is formatted as the same normalised payload (Round-5 U24): the
    // formatter used to re-parse the raw text, so a valid handoff behind the `Compacted
    // session context:` label — or a fence — came back as a duplicated header around raw
    // JSON. `rawOutput` still carries the model's own response verbatim.
    const handoff = formatCompactionHandoff(unwrapSummary(text), touched);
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
