/** Flare Code's immutable tool catalog and worker result helpers. */

/**
 * The fork prompt soft limit: a `scout`/`audit`/`modify` prompt longer than this still runs,
 * and carries a one-line reminder on its result. The working target in every tool
 * description is lower still (`<=400` chars) — specialists inherit the coordinator's whole
 * conversation, so a short brief is what keeps a two-level loop cheap.
 */
export const SOFT_FORK_PROMPT_CHARS = 600;
/** The hard fork prompt cap: a prompt over this many code points is rejected, never run. */
export const MAX_FORK_PROMPT_CHARS = 1200;

export const MAIN_ALLOWED_TOOLS = ['scout', 'audit', 'modify'];
/**
 * The flare tools a worker may call and the main thread may not: they are sold in the
 * wire catalog (Helios shares the KV prefix, so the tool array is immutable) but only
 * exist inside a workspace.
 */
export const WORKER_ONLY_TOOLS = ['read', 'grep', 'edit', 'write', 'shell', 'finish', 'view_image'];
export const SCOUT_ALLOWED_TOOLS = ['read', 'grep', 'shell', 'finish'];
export const SCOUT_VISION_ALLOWED_TOOLS = ['read', 'grep', 'view_image', 'shell', 'finish'];
export const MODIFY_ALLOWED_TOOLS = ['read', 'grep', 'edit', 'write', 'shell', 'finish'];
export const MODIFY_VISION_ALLOWED_TOOLS = ['read', 'grep', 'view_image', 'edit', 'write', 'shell', 'finish'];

export function scoutAllowedTools(capabilities) {
  return capabilities?.supports_vision ? SCOUT_VISION_ALLOWED_TOOLS : SCOUT_ALLOWED_TOOLS;
}

export function modifyAllowedTools(capabilities) {
  return capabilities?.supports_vision ? MODIFY_VISION_ALLOWED_TOOLS : MODIFY_ALLOWED_TOOLS;
}

export function strictToolsEnabled(capabilities) {
  return Boolean(capabilities?.strict_tools && capabilities?.speculative_grammar_delivery);
}

/**
 * Minimum kept clean-reasoning length (Unicode code points) before a loop break uses
 * `continue_final_message` instead of the fallback user nudge. Matches upstream
 * flare-code's `MIN_KEPT_REASONING_CHARS`.
 */
export const MIN_KEPT_REASONING_CHARS = 64;

/**
 * Whether a loop break may resume the final assistant reasoning with
 * `continue_final_message = "content"`. Mirrors upstream flare-code's
 * `supports_continue_final_message`: disabled under strict tools (which use a grammar),
 * for the DeepSeek `dsml` tool parser, or when capabilities explicitly say no.
 *
 * @param {any} capabilities wire capabilities (or a host-side capability snapshot)
 * @param {{ strictTools?: boolean }} [options]
 * @returns {boolean}
 */
export function supportsContinueFinalMessage(capabilities, options = undefined) {
  if (capabilities?.supportsContinueFinalMessage === false
    || capabilities?.supports_continue_final_message === false) {
    return false;
  }
  const strictTools = options?.strictTools ?? strictToolsEnabled(capabilities);
  if (strictTools) return false;
  if (capabilities?.tool_parser_kind === 'dsml' || capabilities?.toolParserKind === 'dsml') {
    return false;
  }
  return true;
}

/**
 * The per-turn tool restriction under strict tools. `allowedTools` may be empty: the field
 * is a possibly-empty subset of the continuation's declared tools, and an empty subset is
 * what stops a turn from calling anything in the shared wire catalog (review F14).
 */
export function allowedToolChoice(allowedTools, requireToolCall) {
  return {
    mode: 'TOOL_CHOICE_ALLOWED',
    allowed_tools: [...allowedTools],
    require_tool_call: requireToolCall,
  };
}

function objectSchema(properties) {
  const props = {};
  const required = [];
  for (const [name, schema] of properties) {
    required.push(name);
    props[name] = schema;
  }
  return { type: 'object', properties: props, required, additionalProperties: false };
}

/**
 * The main-thread tool parameter descriptions. `agent.js` registers these same strings as
 * the DSH tools, so the wire catalog and the registry cannot drift apart.
 */
export const SCOUT_PARAMETER_DESCRIPTION = 'Concise request for specific structured facts (target ≤400 chars; soft limit 600, hard cap 1200 — calls over 1200 fail). Name target files, symbols, signatures, line ranges, invariants, or call sites in 1-2 short sentences; never paste code blocks, diffs, or full specs since the scout reads files directly. Good: "List modules under src/ and locate where request validation and retry state are implemented (signatures and line ranges)." Bad: "Show the full contents of every module." The scout inherits your entire live conversation; skip scout and call modify directly when the task already implies reading most files. Ask only for the minimal facts needed to unblock `modify`; never commission full reverse-engineering.';
export const AUDIT_PARAMETER_DESCRIPTION = 'Concise, targeted read-only review request (target ≤400 chars; soft limit 600, hard cap 1200 — calls over 1200 fail). Name specific files, symbols, or stages and the invariants or behavior to audit in 1-2 short sentences; never paste code blocks, diffs, or full specs since the auditor reads files directly. Returns structured file:line violations, root causes, and targeted pins—never dumps whole files, edits, or prototypes. Good: "Audit parser.rs and validator.rs against the strict-prefix and error-propagation invariants; report violations with file:line evidence." Bad: "Read and dump every file in the repo." Skip audit and call modify directly for small self-contained edit tasks. Ask only for the minimal findings needed to unblock `modify`; never commission full reverse-engineering.';
export const MODIFY_PARAMETER_DESCRIPTION = 'Concise worker brief (target ≤400 chars; soft limit 600, hard cap 1200 — calls over 1200 fail). Name target files, symbols, and intent in 1-2 short sentences; never paste code blocks, diffs, or full specs since the worker reads files directly. The builder inherits your entire live conversation (the user\'s full request and every prior scout brief/pin), so never overexplain, repeat context, or prescribe line-by-line fixes—trust it to read all needed files, diagnose details, implement, and verify. If a change needs more detail than 1-2 short sentences, split it into smaller sequential `modify` calls. Keep each task to one small verifiable milestone.';

function staticScoutSchema() {
  return objectSchema([[
    'question',
    {
      type: 'string',
      minLength: 1,
      maxLength: MAX_FORK_PROMPT_CHARS,
      description: SCOUT_PARAMETER_DESCRIPTION,
    },
  ]]);
}

function staticAuditSchema() {
  return objectSchema([[
    'question',
    {
      type: 'string',
      minLength: 1,
      maxLength: MAX_FORK_PROMPT_CHARS,
      description: AUDIT_PARAMETER_DESCRIPTION,
    },
  ]]);
}

function staticModifySchema() {
  return objectSchema([[
    'task',
    {
      type: 'string',
      minLength: 1,
      maxLength: MAX_FORK_PROMPT_CHARS,
      description: MODIFY_PARAMETER_DESCRIPTION,
    },
  ]]);
}

function staticReadSchema() {
  return objectSchema([
    ['path', {
      type: 'string',
      minLength: 1,
      description: 'Path to a file inside the repository or a registered shell spill log path.',
    }],
    ['start_line', {
      type: ['integer', 'null'],
      minimum: 1,
      description: 'Optional 1-indexed inclusive first line to read.',
    }],
    ['end_line', {
      type: ['integer', 'null'],
      minimum: 1,
      description: 'Optional 1-indexed inclusive last line to read.',
    }],
  ]);
}

function staticGrepSchema() {
  return objectSchema([
    ['pattern', {
      type: 'string',
      minLength: 1,
      description: 'Rust regular expression matched against each line, unanchored; use `(?i)` for case-insensitivity.',
    }],
    ['path', {
      type: 'string',
      minLength: 1,
      description: 'File or directory to search, relative to the repository root (pass "." for the repository root).',
    }],
    ['glob', {
      type: ['array', 'null'],
      items: { type: 'string', minLength: 1 },
      description: 'Optional glob filters; a leading `!` excludes matching paths.',
    }],
    ['max_matches', {
      type: ['integer', 'null'],
      minimum: 1,
      maximum: 500,
      description: 'Optional maximum number of matches to return (default 50, maximum 500).',
    }],
    ['offset', {
      type: ['integer', 'null'],
      minimum: 0,
      description: 'Optional number of matches to skip before returning results (default 0).',
    }],
  ]);
}

function staticEditSchema() {
  return objectSchema([
    ['path', { type: 'string', minLength: 1, description: 'Path to the existing text file to modify.' }],
    ['target', { type: 'string', minLength: 1, description: 'Exact existing text span to replace (must occur exactly once in the file).' }],
    ['replacement', { type: 'string', description: 'Replacement text (use an empty string to delete target).' }],
  ]);
}

function staticWriteSchema() {
  return objectSchema([
    ['path', { type: 'string', minLength: 1, description: 'File path to create or overwrite. Paths under .git/ are rejected.' }],
    ['content', { type: 'string', description: 'Complete UTF-8 contents to write to the file.' }],
  ]);
}

function staticShellSchema() {
  return objectSchema([
    ['command', {
      type: 'string',
      minLength: 1,
      description: 'Shell command executed in a PTY inside the isolated overlay workspace (bash when available, /bin/sh fallback). Use rg, find, git, cargo, pytest, etc.',
    }],
    ['cwd', {
      type: 'string',
      minLength: 1,
      description: 'Working directory relative to the repository root (pass "." for repository root).',
    }],
    ['timeout_seconds', {
      type: ['integer', 'null'],
      minimum: 1,
      maximum: 600,
      description: 'Optional execution timeout in seconds (default 120, maximum 600).',
    }],
  ]);
}

function staticViewImageSchema() {
  return objectSchema([[
    'path',
    { type: 'string', minLength: 1, description: 'Path to a local PNG, JPEG, WebP, or GIF image file to inspect visually inside the active transaction.' },
  ]]);
}

function staticFinishSchema(supportsVision) {
  const props = [
    ['success', {
      type: 'boolean',
      description: "True once the transaction's goal is achieved (for modify: edits complete and verified; for scout/audit: intelligence or audit findings retrieved and synthesized); false otherwise.",
    }],
    ['summary', {
      type: 'string',
      description: 'For scout: a crisp, authoritative brief (exact file paths, symbols, types, signatures, invariants, line numbers, and requested outputs) delivering actionable intelligence so the main thread never needs a follow-up scout or raw file dump. For audit: structured file:line findings, invariant violations, and root causes without dumping whole files. For modify: a crisp authoritative summary of edits made, APIs added/updated, and verification results (or concrete failure reason).',
    }],
    ['pins', {
      type: 'array',
      description: 'Targeted in-repo UTF-8 line spans to hydrate verbatim from disk back into the main thread (typically empty for modify).',
      items: {
        type: 'object',
        properties: {
          path: { type: 'string', minLength: 1 },
          start_line: { type: 'integer', minimum: 1 },
          end_line: { type: 'integer', minimum: 1 },
          note: { type: 'string' },
        },
        required: ['path', 'start_line', 'end_line', 'note'],
        additionalProperties: false,
      },
    }],
  ];
  if (supportsVision) {
    props.push(['image_pins', {
      type: 'array',
      description: "Optional in-repo image file paths (PNG/JPEG/WebP/GIF) to expand visually from disk into the main thread's tool result when visual details must be seen directly on the main thread. Keep empty for routine intermediate screenshots.",
      items: {
        type: 'object',
        properties: {
          path: { type: 'string', minLength: 1 },
          note: { type: 'string' },
        },
        required: ['path', 'note'],
        additionalProperties: false,
      },
    }]);
  }
  return objectSchema(props);
}

/**
 * `modify`'s description, shared by the DSH tool registry (`agent.js`) and the wire catalog.
 * Only the vision variant names `view_image` and `image_pins`: a non-vision server has
 * neither the tool nor the `finish.image_pins` parameter.
 */
function modifyDescription(vision) {
  const tools = vision
    ? '`read`, `grep`, `view_image`, `edit`, `write`, `shell`, `finish`'
    : '`read`, `grep`, `edit`, `write`, `shell`, `finish`';
  const inspect = vision ? 'inspects artifacts visually, ' : '';
  const imagePins = vision ? ' Optional `image_pins` expand final artifacts visually.' : '';
  return `Delegate an edit task to an autonomous builder in an isolated copy-on-write workspace (${tools}) with your full live context. Hand it the high-level objective and acceptance criteria (not line-by-line recipes); it reads every full file it needs, runs diagnostics/experiments, implements directly in the workspace, ${inspect}and verifies its changes. Keep each \`modify\` call a light, self-contained unit—one cohesive feature, fix, or small cluster of files—not a monolithic pass; run \`modify\` calls sequentially when their units share files, depend on each other's types, APIs, or outputs, or need \`git commit\` or build outputs preserved, and in parallel only when their edits are strictly file-disjoint and interface-independent. **Checkpoint, don't marathon:** Keep each \`modify\` chunk small enough to implement and verify in a few minutes (target well under half its 128-round budget); call \`finish(success: true, ...)\` as soon as the chunk works so its overlay applies to the live repository before the next \`modify\` starts—never hold a multi-feature implementation or long full-suite run uncommitted inside one worker. Treat its returned summary, diff, and verification results as authoritative—do not dispatch follow-up \`scout\` calls to re-read or re-verify its edits. On \`success: true\`, a single \`modify\` applies its accepted worktree as-is (including build caches, gitignored outputs, \`.git/\`, symlinks, and permissions); parallel \`modify\` calls in one turn 3-way merge eligible non-ignored source files only (discarding gitignored files, \`.git/\`, and build caches; overlapping edits emit conflict markers; never have parallel \`modify\` workers \`git commit\`). Failed or cancelled workers roll back atomically with 0 bytes written.${imagePins}`;
}

/** Build the full immutable tool catalog declared once at token 0. */
export function buildFlareCatalog(capabilities) {
  const strict = strictToolsEnabled(capabilities);
  const vision = Boolean(capabilities?.supports_vision);
  const defs = [
    {
      name: 'scout',
      description: vision
        ? 'Dispatch a rapid, surgical read-only information-retrieval and synthesis scout (`read`, `grep`, `view_image`, `shell`, `finish`; source tree mounted read-only) sharing your live KV prefix to retrieve specific facts or inspect images and return actionable intelligence plus targeted pins and optional visual image pins. Batch independent questions into one parallel `scout` round, then delegate implementation to `modify` (leave prototyping, coding, and verification to `modify`). **Scout budget:** one focused wave only (target <=20 rounds; 32-round cap); ask only for the minimal facts needed to unblock `modify` and never commission full reverse-engineering.'
        : 'Dispatch a rapid, surgical read-only information-retrieval and synthesis scout (`read`, `grep`, `shell`, `finish`; source tree mounted read-only) sharing your live KV prefix to retrieve specific facts and return actionable intelligence plus targeted pins. Batch independent questions into one parallel `scout` round, then delegate implementation to `modify` (leave prototyping, coding, and verification to `modify`). **Scout budget:** one focused wave only (target <=20 rounds; 32-round cap); ask only for the minimal facts needed to unblock `modify` and never commission full reverse-engineering.',
      parameters: staticScoutSchema(),
      strict,
    },
    {
      name: 'audit',
      description: vision
        ? 'Dispatch a targeted read-only code review or invariant audit (`read`, `grep`, `view_image`, `shell`, `finish`; source tree mounted read-only) sharing your live KV prefix to audit named files, symbols, or stages against stated invariants and report structured `file:line` violations, root causes, and targeted pins (and optional visual image pins) without dumping whole files, editing, or prototyping. Ideal for parallel fan-out across independent subsystems or read-only review requests; do not chain `scout` -> `audit` -> `modify` on small self-contained edit tasks where `modify` can own the single pass directly. Keep audits bounded to the named files/symbols/stages (target <=20 rounds; 32-round cap) and ask only for the minimal findings needed to unblock `modify`; never commission full reverse-engineering.'
        : 'Dispatch a targeted read-only code review or invariant audit (`read`, `grep`, `shell`, `finish`; source tree mounted read-only) sharing your live KV prefix to audit named files, symbols, or stages against stated invariants and report structured `file:line` violations, root causes, and targeted pins without dumping whole files, editing, or prototyping. Ideal for parallel fan-out across independent subsystems or read-only review requests; do not chain `scout` -> `audit` -> `modify` on small self-contained edit tasks where `modify` can own the single pass directly. Keep audits bounded to the named files/symbols/stages (target <=20 rounds; 32-round cap) and ask only for the minimal findings needed to unblock `modify`; never commission full reverse-engineering.',
      parameters: staticAuditSchema(),
      strict,
    },
    {
      name: 'modify',
      description: modifyDescription(vision),
      parameters: staticModifySchema(),
      strict,
    },
    {
      name: 'read',
      description: 'Read numbered lines from a UTF-8 text file inside the active transaction (capped at 2000 lines / 64 KiB per call).',
      parameters: staticReadSchema(),
      strict,
    },
    {
      name: 'grep',
      description: 'Search file contents under `path` for lines matching a Rust regular expression, returning `path:line:text` matches in path order. Respects ignore files and skips hidden and binary files. Use `path` and `glob` to narrow, `offset` to page past `max_matches`, and `read` to see a matched line in context.',
      parameters: staticGrepSchema(),
      strict,
    },
    {
      name: 'edit',
      description: 'Replace one exact occurrence of target text in a file inside the active edit transaction and return a unified diff.',
      parameters: staticEditSchema(),
      strict,
    },
    {
      name: 'write',
      description: 'Create or overwrite a UTF-8 text file inside the active edit transaction, creating parent directories as needed.',
      parameters: staticWriteSchema(),
      strict,
    },
    {
      name: 'shell',
      description: "Run a shell command in a PTY inside the active transaction's isolated filesystem (use rg, find, git, cargo, pytest, etc.).",
      parameters: staticShellSchema(),
      strict,
    },
    {
      name: 'finish',
      description: vision
        ? 'Complete the active transaction and return `{success, summary, pins, image_pins}` to the main thread (committing edits on `success=true` in edit transactions, or discarding scratch state). Call `finish` alone once actions and checks are done.'
        : 'Complete the active transaction and return `{success, summary, pins}` to the main thread (committing edits on `success=true` in edit transactions, or discarding scratch state). Call `finish` alone once actions and checks are done.',
      parameters: staticFinishSchema(vision),
      strict,
    },
  ];
  if (vision) {
    defs.push({
      name: 'view_image',
      description: 'Inspect a local PNG, JPEG, WebP, or GIF image visually inside the active transaction (ephemeral to the worker unless pinned via `finish.image_pins`).',
      parameters: staticViewImageSchema(),
      strict,
    });
  }
  return defs;
}

/** Flare wire form of the catalog: parameters_json is serialized once, byte-identically. */
export function buildFlareWireTools(capabilities) {
  return buildFlareCatalog(capabilities).map(tool => ({
    name: tool.name,
    description: tool.description,
    parameters_json: JSON.stringify(tool.parameters),
    strict: tool.strict,
  }));
}

/**
 * The DSH-side registration spec for one main-thread worker tool, read straight from the
 * catalog `buildFlareCatalog` sends on the wire, so the registry's description and
 * parameter description cannot drift from the catalog. The DSH registry is built before
 * the server's capabilities are known, so it defaults to the non-vision variant (the wire
 * catalog still uses the live capabilities). Returns undefined for any other name.
 */
export function mainToolSpec(kind, capabilities = { supports_vision: false }) {
  if (!MAIN_ALLOWED_TOOLS.includes(kind)) return undefined;
  const def = buildFlareCatalog(capabilities).find(tool => tool.name === kind);
  if (def === undefined) return undefined;
  const parameterName = kind === 'modify' ? 'task' : 'question';
  const parameterDescription = def.parameters.properties[parameterName]?.description ?? '';
  return { name: def.name, parameterName, parameterDescription, description: def.description };
}

export function parseWorkerReturnJson(raw) {
  let trimmed = String(raw ?? '').trim();
  if (trimmed.length === 0) return undefined;
  if (trimmed.startsWith('```')) {
    trimmed = trimmed
      .replace(/^```(?:json)?/, '')
      .replace(/```$/, '')
      .trim();
  }
  let value;
  try {
    value = JSON.parse(trimmed);
  } catch {
    return undefined;
  }
  if (value === null || typeof value !== 'object' || typeof value.success !== 'boolean') return undefined;
  if (typeof value.summary !== 'string') return undefined;
  const summary = value.summary.trim();
  const parsePins = (items, image) => {
    if (!Array.isArray(items)) return [];
    return items.flatMap(item => {
      if (item === null || typeof item !== 'object') return [];
      const path = typeof item.path === 'string' ? item.path.trim() : '';
      if (path.length === 0) return [];
      const note = typeof item.note === 'string' ? item.note.trim() : '';
      if (image) return [{ path, note }];
      const start = Number(item.start_line);
      const end = Number(item.end_line);
      if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end)) return [];
      return [{ path, start_line: start, end_line: end, note }];
    });
  };
  return {
    success: value.success,
    summary,
    pins: parsePins(value.pins, false),
    image_pins: parsePins(value.image_pins, true),
  };
}

/** Build flare-code's strict JSON Schema enforcing grounded touched-file citations. */
export function buildCompactionSchema(touchedFiles = new Set()) {
  const allowed = [...touchedFiles].filter(path => typeof path === 'string' && path.length > 0).sort();
  const touchedSchema = allowed.length === 0
    ? { type: 'array', maxItems: 0, items: { type: 'string' } }
    : {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          path: { type: 'string', enum: allowed },
          note: { type: 'string' },
        },
        required: ['path', 'note'],
        additionalProperties: false,
      },
    };
  return JSON.stringify({
    type: 'object',
    properties: {
      goal: { type: 'string' },
      completed_edits: { type: 'array', items: { type: 'string' } },
      open_issues: { type: 'array', items: { type: 'string' } },
      touched_files: touchedSchema,
    },
    required: ['goal', 'completed_edits', 'open_issues', 'touched_files'],
    additionalProperties: false,
  });
}

export function buildCompactionPrompt(schemaJson) {
  return `Summarize our session so far so a fresh continuation can resume without losing work.\n\n[OUTPUT FORMAT] Respond ONLY with a JSON value matching this exact JSON Schema (no Markdown fences or surrounding prose):\n${schemaJson}`;
}

/** Whether `value` is a string with something in it other than whitespace. */
function nonBlankString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

/**
 * A leading Markdown code fence: three or more backticks or tildes, an optional language tag
 * in any case (```` ```JSON ````, ```` ```json ````, ```` ``` ````), then the body on the same
 * or the next line (Round-4 T08).
 */
const CODE_FENCE_OPEN = /^(?:`{3,}|~{3,})[ \t]*([A-Za-z0-9_+.-]*)[ \t]*\r?\n?/;

/** A closing Markdown code fence at the end of the text. */
const CODE_FENCE_CLOSE = /(?:`{3,}|~{3,})[ \t]*$/;

/**
 * The text with one surrounding Markdown code fence removed.
 *
 * The fence language is matched in any case (Round-4 T08: a ```` ```JSON ```` fence used to
 * survive stripping and made a structured handoff — or a blank one — read as prose), and a
 * lone opening fence with no closing one (a truncated answer) loses its prefix as well.
 *
 * @param {unknown} raw
 * @returns {string}
 */
export function stripCodeFence(raw) {
  let candidate = String(raw ?? '').trim();
  const open = CODE_FENCE_OPEN.exec(candidate);
  if (open === null) return candidate;
  candidate = candidate.slice(open[0].length);
  const close = CODE_FENCE_CLOSE.exec(candidate);
  if (close !== null) candidate = candidate.slice(0, close.index);
  return candidate.trim();
}

/** The `Compacted session context:` wrapper the handoff formatter prints, in any case. */
const HANDOFF_WRAPPER_LABEL = /^Compacted\s+session\s+context:\s*/i;

/**
 * A compaction answer with its wrapper layers removed: a Markdown fence in any language tag
 * and any case (```` ```JSON ````, ```` ```json ````, ```` ``` ````) and the
 * `Compacted session context:` label line, stripped until nothing is left to strip
 * (Round-4 T08, Round-5 U24).
 *
 * The answer is classified, validated and formatted after this, so a valid handoff that
 * arrived behind the formatter's own label formats as a structured handoff — not as a
 * duplicated header around raw JSON — and a blank one is still recognised as an attempt at
 * the handoff rather than read as prose.
 *
 * @param {unknown} raw
 * @returns {string}
 */
export function unwrapCompactionAnswer(raw) {
  let candidate = String(raw ?? '').trim();
  for (let pass = 0; pass < 4; pass += 1) {
    const before = candidate;
    candidate = stripCodeFence(candidate).trim();
    candidate = candidate.replace(HANDOFF_WRAPPER_LABEL, '').trim();
    if (candidate === before) break;
  }
  return candidate;
}

/** The exact top-level keys {@link buildCompactionSchema} declares (`additionalProperties: false`). */
const HANDOFF_KEYS = new Set(['goal', 'completed_edits', 'open_issues', 'touched_files']);

/** The exact keys one `touched_files` item declares (`additionalProperties: false`). */
const TOUCHED_FILE_KEYS = new Set(['path', 'note']);

/**
 * One compaction answer parsed against the required handoff schema.
 *
 * Returns the parsed object only when `raw` (optionally inside a Markdown fence) is a JSON
 * value that actually carries a usable handoff (review F13, re-audit H12, Round-3 R20):
 * - every required field is present with its declared type — `goal` (string),
 *   `completed_edits` / `open_issues` / `touched_files` (arrays);
 * - `goal` is not blank, and every `completed_edits` / `open_issues` item is a non-blank
 *   string — a blank goal with empty lists used to be accepted and persisted as
 *   `Compacted session context:\nGoal: \n` over thousands of tokens of live history;
 * - every `touched_files` item is an object with a non-empty `path` and a non-blank `note`,
 *   and — when `allowedPaths` is given — a `path` the session actually touched (the schema's
 *   `enum`): a hallucinated citation is a schema violation, not something to print;
 * - no key outside the declared set appears at either object level, because the schema
 *   closes both with `additionalProperties: false` and the handoff formatter prints only the
 *   declared keys: an extra `remaining_steps: [...]` would otherwise be accepted and
 *   silently dropped from the handoff that replaces the live history (Round-3 R20).
 *
 * `undefined` otherwise: an unparseable or schema-violating answer is not a summary.
 *
 * @param {unknown} raw
 * @param {Iterable<string>} [allowedPaths] the paths the session touched, when the caller has them
 * @returns {{ goal: string, completed_edits: string[], open_issues: string[], touched_files: Array<{ path: string, note: string }> } | undefined}
 */
export function parseCompactionPayload(raw, allowedPaths = undefined) {
  // The same normalisation the answer is classified under: a payload behind a fence or the
  // formatter's own label is still that payload (Round-5 U24).
  const candidate = unwrapCompactionAnswer(raw);
  let parsed;
  try {
    parsed = JSON.parse(candidate);
  } catch {
    return undefined;
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined;
  // `additionalProperties: false` at the top level (Round-3 R20): an extra key is a schema
  // violation, and the formatter prints only the declared keys, so accepting it would drop
  // whatever it carried from the handoff that replaces the live history.
  for (const key of Object.keys(parsed)) {
    if (!HANDOFF_KEYS.has(key)) return undefined;
  }
  if (!nonBlankString(parsed.goal)) return undefined;
  if (!Array.isArray(parsed.completed_edits)
    || !Array.isArray(parsed.open_issues)
    || !Array.isArray(parsed.touched_files)) {
    return undefined;
  }
  for (const item of [...parsed.completed_edits, ...parsed.open_issues]) {
    if (!nonBlankString(item)) return undefined;
  }
  const permitted = allowedPaths === undefined
    ? undefined
    : (allowedPaths instanceof Set ? allowedPaths : new Set(allowedPaths));
  for (const item of parsed.touched_files) {
    if (item === null || typeof item !== 'object' || Array.isArray(item)) return undefined;
    // The item schema is closed too: only `path` and `note` are printed from a citation.
    for (const key of Object.keys(item)) {
      if (!TOUCHED_FILE_KEYS.has(key)) return undefined;
    }
    if (!nonBlankString(item.path) || !nonBlankString(item.note)) return undefined;
    if (permitted !== undefined && !permitted.has(item.path)) return undefined;
  }
  return parsed;
}

/** Parse the schema-constrained compaction answer and format flare-code's handoff prompt. */
export function formatCompactionHandoff(raw, touchedFiles = new Set()) {
  // Validate and format the SAME normalised answer (Round-5 U24): a valid handoff that came
  // behind the formatter's own label used to re-parse as `undefined` here and be printed as
  // a second `Compacted session context:` header around raw JSON.
  const trimmed = unwrapCompactionAnswer(raw);
  const parsed = parseCompactionPayload(trimmed, touchedFiles);
  if (parsed === undefined) return `Compacted session context:\n${trimmed}`;
  let out = 'Compacted session context:\n';
  out += `Goal: ${parsed.goal.trim()}\n`;
  if (parsed.completed_edits.length > 0) {
    out += 'Completed edits:\n';
    for (const item of parsed.completed_edits) out += `- ${item.trim()}\n`;
  }
  if (parsed.open_issues.length > 0) {
    out += 'Open issues:\n';
    for (const item of parsed.open_issues) out += `- ${item.trim()}\n`;
  }
  if (parsed.touched_files.length > 0) {
    out += 'Touched files:\n';
    for (const item of parsed.touched_files) out += `- ${item.path}: ${item.note.trim()}\n`;
  }
  return out;
}
