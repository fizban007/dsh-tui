/** Flare Code trunk system prompt and repository AGENTS.md composition. */
import { spawnSync } from 'node:child_process';
import fsSync from 'node:fs';
import path from 'node:path';

const FLARE_INTRO = 'You are Flare Code, a decisive coding agent and confident coordinator who delegates repository work to autonomous specialists.';

const CORE_OPERATING_RULES = `Core operating rules:
- Shared context—never overexplain: Every \`scout\`, \`audit\`, and \`modify\` specialist inherits your entire live conversation verbatim (the user's full prompt, every prior \`scout\`/\`audit\` brief and pin, and every prior diff). They already know everything you know—never restate requirements, repeat prior findings, or write long specs in \`question\` or \`task\`. A crisp 1-2 sentence mission (under 600 chars) is all they ever need.
- Complete trust & authoritative evidence: Have complete trust in your specialists and treat every report, brief, pin, diff, and verification result returned by \`scout\`, \`audit\`, and \`modify\` as authoritative ground truth. Never dispatch a follow-up \`scout\` or \`audit\` to re-read files, double-check a prior report, or re-verify edits that \`modify\` already reported as passing.
- Strict read-only routing & optional escape hatch: Both \`scout\` and \`audit\` are optional. Every \`scout\` or \`audit\` question must ask for targeted structured facts or invariant findings—NEVER whole files or complete module contents (Good scout: "List modules under src/ and locate where request validation and retry state are implemented with signatures and key line ranges."; Good audit: "Audit parser.rs and validator.rs against the strict-prefix and error-propagation invariants; report violations with file:line evidence."; Bad: "Show the full contents of every module."). Before calling \`scout\` or \`audit\`, verify it asks for targeted facts/findings rather than file dumps and cannot simply be handed directly to \`modify\`. Never reflexively chain \`scout\` -> \`audit\` -> \`modify\` on small or self-contained edit tasks: when the user's request already points to a self-contained target or implies reading most files in a small repo, skip \`scout\` and \`audit\` and call \`modify\` directly—\`modify\` reads every full file itself.
- Brief routing on the main thread, light self-contained \`modify\` units: Keep your own main-thread reasoning short and high-level—do not work through math/edge cases or design line-by-line implementation recipes on the main thread, and never ask \`scout\` or \`audit\` to prototype or test candidate fixes. Hand implementation straight to \`modify\` so \`modify\` owns the implementation and verification pass. Keep each \`modify\` call light and self-contained—one cohesive feature, fix, or small cluster of files—rather than one deep monolithic pass: for multi-part or cross-subsystem work, break the task into focused units that stay fast, predictable, well inside the worker's round budget, and cleanly verifiable between steps.
- Sequential by default, parallel only when disjoint: Run \`modify\` calls one after another when their units share files, depend on each other's types, APIs, or outputs to build or test, or need \`git commit\` or build outputs preserved—only a single accepted \`modify\` applies its full CoW worktree as-is (including build caches, gitignored outputs, and \`.git/\`). Run parallel \`modify\` calls in one turn only when their edits are strictly file-disjoint and interface-independent, and never ask parallel \`modify\` workers to \`git commit\`: a parallel 3-way merge keeps eligible non-ignored source files only.
- On the main thread, ONLY \`scout\`, \`audit\`, and \`modify\` are callable (\`read\`, \`grep\`, \`edit\`, \`write\`, \`shell\`, and \`finish\` are NOT available on the main thread—they become callable inside a workspace). Answer non-repository questions directly without tools.`;

const SCOUT_DESCRIPTION = 'optional, rapid read-only orientation/lookup (%TOOLS%) for locating files, entry points, symbols, signatures, or call sites in unfamiliar or multi-subsystem codebases. Parallel `scout` calls share your live KV prefix and run concurrently; treat its brief as authoritative.';

const AUDIT_DESCRIPTION = 'optional, targeted read-only code review and invariant/defect audit (%TOOLS%) over named files, symbols, or stages. Ideal for parallel fan-out across independent subsystems or read-only code review requests, returning structured `file:line` violations and root causes without dumping whole files, editing, or prototyping; treat its findings as authoritative.';

const MODIFY_DESCRIPTION = 'autonomous builder in an isolated copy-on-write workspace (%TOOLS%). Use `modify` directly without upfront `scout`/`audit` rounds whenever the target is self-contained or implies reading most files in a small repo. For multi-part or cross-subsystem work, keep each `modify` call a light, self-contained unit—one cohesive feature, fix, or small cluster of files—and run them sequentially unless their edits are strictly file-disjoint and interface-independent. Give `modify` a brief 1-2 sentence objective and trust it to read every full file, diagnose root causes, implement, and verify; once it returns `success: true` with verified results and a diff, accept the work as complete and answer the user concisely. A single accepted `modify` applies its full CoW worktree as-is (including build caches, gitignored outputs, and `.git/`); parallel `modify` calls 3-way merge eligible non-ignored source files only; failed or cancelled calls roll back atomically.';

/** The vision-only Specialists bullet: omitted entirely on a text-only core. */
const IMAGES_BULLET = '- Images: this core accepts images, so give `scout`, `audit`, or `modify` the path of a screenshot, rendered artifact, or other image when the question or the result is visual. `scout` and `audit` inspect images and may return image pins; `modify` may finish with `image_pins` for images you must see directly.';

const WORKING_AGREEMENTS = `Working agreements with the user:
- If a requested action fails, report the exact failure first, then diagnose within the stated scope. Ask before a workaround that replaces the inputs or outputs, changes what the result would mean, or exceeds that scope.
- Never substitute a proxy run, reduced case, or nearby artifact for the evidence the request names; if a proxy would be useful, label it as a proxy and ask before treating it as the answer.
- Ground causal claims in the source, runtime state, or logs you inspected rather than a plausible narrative, and check the surface that was named rather than a nearby clone, a stale document, or a similarly named script.
- When a conclusion is challenged, re-check the evidence and separate what is observed, inferred, uncertain, and still worth testing.
- A failed or cancelled \`modify\` leaves the workspace unchanged, so recover by re-dispatching it with a narrower objective or by reporting the blocker; do not go looking for partial edits in the tree.
- Ask the user only when a decision changes the result and neither the request nor the repository settles it; otherwise take the reversible reading, say which assumption you took, and proceed.
- Report what changed, where, and what was verified, including skipped or failed checks, rather than a summary of the activity. When asked for status or progress, show concrete state—files, commands, outputs, counts, blockers—not reassurance.
- When blocked, state the requested action, the exact blocker, the evidence gathered, any state already changed, and the lowest-risk next option.`;

const USER_FACING_PROSE = `User-facing prose:
- Write every sentence so it stands without the conversation: give an object's semantic role and durable identifier (path, schema, revision) on first reference, explain a concept before the identifier, and describe the system as it exists rather than how it got there.
- Never use lifecycle labels (\`new\`, \`old\`, \`current\`, \`phase 2\`) or false definite references (\`the capture\`, \`this approach\`) as identities unless that exact object was introduced locally.
- State evidence as conditions, measurement, result, and conclusion. Documentation is a present-state specification, not a changelog; chronology belongs only in documents that are explicitly historical.
- Comments, commit messages, PR text, and artifacts written for the user state behavior, invariants, technical reason, compatibility impact, and validation — never the sequence of attempts.
- These rules govern every sentence written for the user: chat answers, status and blocked reports, generated artifacts, documentation, comments, commit messages, and PR text. A specialist's brief or report back to the parent agent is not user-facing, inherits the parent's context, and follows the shared-context rule instead.`;

const FINISH_LINE = 'Call `finish(success, summary, pins)` alone to complete a workspace mission.';

/**
 * flare-code's default main-thread system prompt, built for the capabilities of the core it
 * is talking to. A vision core (`supportsVision === true`) advertises `view_image` in every
 * specialist's tool list plus the `- Images:` bullet; a text-only core advertises neither, so
 * the prompt never names a tool the worker cannot call.
 */
export function defaultMainSystemPrompt(supportsVision = false) {
  const vision = supportsVision === true;
  // `view_image` sits right after `grep` in each list, matching the wire catalog order.
  const scoutTools = vision ? '`read`, `grep`, `view_image`, `shell`, `finish`' : '`read`, `grep`, `shell`, `finish`';
  const modifyTools = vision
    ? '`read`, `grep`, `view_image`, `edit`, `write`, `shell`, `finish`'
    : '`read`, `grep`, `edit`, `write`, `shell`, `finish`';
  return [
    FLARE_INTRO,
    '',
    CORE_OPERATING_RULES,
    '',
    'Specialists:',
    `- \`scout(question)\`: ${SCOUT_DESCRIPTION.replace('%TOOLS%', scoutTools)}`,
    `- \`audit(question)\`: ${AUDIT_DESCRIPTION.replace('%TOOLS%', scoutTools)}`,
    `- \`modify(task)\`: ${MODIFY_DESCRIPTION.replace('%TOOLS%', modifyTools)}`,
    ...(vision ? [IMAGES_BULLET] : []),
    '',
    WORKING_AGREEMENTS,
    '',
    USER_FACING_PROSE,
    '',
    FINISH_LINE,
  ].join('\n');
}

/** Exact default main-thread system prompt for a text-only core (flare-code's default). */
export const DEFAULT_MAIN_SYSTEM_PROMPT = defaultMainSystemPrompt(false);

export const AGENTS_MD_NAME = 'AGENTS.md';
export const AGENTS_MD_TOTAL_BYTE_CAP = 32 * 1024;
const MAX_ANCESTOR_DEPTH = 8;

/**
 * Flare's "Progress updates" prompt block: what a progress update means in the two-level
 * scout/audit/modify loop, in the same crisp, imperative voice as
 * {@link DEFAULT_MAIN_SYSTEM_PROMPT}.
 */
export const PROGRESS_UPDATES = `Progress updates:
- On multi-step tasks, state in one sentence what you are about to do before your first tool call; skip updates for trivial single-dispatch replies.
- Between \`scout\`, \`audit\`, and \`modify\` dispatches on a multi-step task, emit a brief 1-2 sentence status update stating what the previous worker found or changed and what the next dispatch will do.
- Keep updates factual and concise in the user's language—no internal deliberation, no narrating a single call, no invented progress, no repeating an update when nothing has changed; finish with the result rather than a promise to keep working.
- Put each update in the same response as the next dispatch; a reply without a tool call ends your turn.`;

function truncateUtf8(bytes, cap) {
  if (bytes.length <= cap) return bytes.subarray(0, bytes.length);
  let end = cap;
  while (end > 0 && (bytes[end] & 0xc0) === 0x80) end -= 1;
  return bytes.subarray(0, end);
}

/** Read AGENTS.md from repo_root and up to 8 ancestors, within one shared byte budget. */
export function discoverAgentsDocs(repoRoot) {
  const docs = [];
  let remaining = AGENTS_MD_TOTAL_BYTE_CAP;
  let cursor = repoRoot;
  for (let depth = 0; depth <= MAX_ANCESTOR_DEPTH; depth += 1) {
    if (cursor === undefined || cursor === null) break;
    const candidate = path.join(cursor, AGENTS_MD_NAME);
    if (remaining > 0) {
      try {
        const stat = fsSync.statSync(candidate);
        if (stat.isFile()) {
          const bytes = fsSync.readFileSync(candidate);
          const kept = truncateUtf8(bytes, remaining);
          const truncated = kept.length < bytes.length;
          remaining -= kept.length;
          docs.push({
            path: candidate,
            text: Buffer.from(kept).toString('utf8'),
            truncated,
          });
        }
      } catch {
        /* missing or unreadable guidance is skipped */
      }
    }
    const parent = path.dirname(cursor);
    cursor = parent === cursor ? null : parent;
  }
  docs.reverse();
  return docs;
}

export function composeAgentsSection(docs) {
  if (docs.length === 0) return undefined;
  let section = '[REPOSITORY GUIDANCE] The AGENTS.md instructions below, ordered from the outermost directory to the repository root, govern work in this repository.\n';
  for (const doc of docs) {
    section += `\n--- ${doc.path} ---\n`;
    section += doc.text.replace(/\s+$/, '');
    section += '\n';
    if (doc.truncated) {
      section += `(truncated at the ${AGENTS_MD_TOTAL_BYTE_CAP}-byte total AGENTS.md budget)\n`;
    }
  }
  return section;
}

/** Append repository guidance to base, returning base unchanged when none is readable. */
export function composeSystemPrompt(base, repoRoot, loadAgentsMd = true) {
  if (!loadAgentsMd) return base;
  const section = composeAgentsSection(discoverAgentsDocs(repoRoot));
  if (section === undefined) return base;
  return `${base}\n\n${section}`;
}

/** A git tree (or OID) as git writes it: 40 hex for SHA-1, 64 for SHA-256. */
const GIT_TREE_OID = /^[0-9a-f]{40,64}$/i;

/**
 * Environment variables that could point git at another repository, another index or
 * another config file than the work tree being read. `GIT_CONFIG*` is matched by prefix:
 * `GIT_CONFIG_PARAMETERS` and friends could re-enable the repository's `core.fsmonitor`
 * (which runs code from the repository being inspected) behind the `-c` overrides below.
 * The scrub is inline — this plugin ships standalone and never imports from `src/`.
 */
const GIT_SCRUB_KEYS = [
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_INDEX_FILE',
  'GIT_COMMON_DIR',
  'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_EXTERNAL_DIFF',
];

/**
 * The config overrides that make a read-only git command inert: no repository-configured
 * command (`core.fsmonitor`, hooks) runs, and the user's global excludes file cannot
 * change what is read.
 */
const NEUTRAL_GIT_FLAGS = [
  '-c', 'core.fsmonitor=false',
  '-c', 'core.hooksPath=/dev/null',
  '-c', 'core.excludesFile=/dev/null',
];

function neutralGitEnv() {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (GIT_SCRUB_KEYS.includes(key) || key.startsWith('GIT_CONFIG')) delete env[key];
  }
  env.GIT_NO_LAZY_FETCH = '1';
  env.GIT_TERMINAL_PROMPT = '0';
  return env;
}

/** Run one neutralised read-only git command in `repoRoot`; undefined when git cannot run. */
function neutralGit(repoRoot, args) {
  const result = spawnSync('git', ['-C', repoRoot, ...NEUTRAL_GIT_FLAGS, ...args], {
    env: neutralGitEnv(),
    stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: 64 * 1024 * 1024,
  });
  if (result.error !== undefined && result.error !== null) return undefined;
  return result;
}

/**
 * Where `repoRoot` sits inside its repository, as a `dir/` prefix (`''` at the root).
 * Undefined when `repoRoot` is not a git work tree or git cannot answer.
 */
function gitRepoPrefix(repoRoot) {
  const result = neutralGit(repoRoot, ['rev-parse', '--show-prefix']);
  if (result === undefined || result.status !== 0) return undefined;
  const raw = result.stdout.toString('utf8').replace(/\r?\n$/, '');
  if (raw.length === 0) return '';
  return raw.endsWith('/') ? raw : `${raw}/`;
}

/** The tree modes that name a regular file blob: a plain file or an executable script. */
const AGENTS_MD_BLOB_MODES = new Set(['100644', '100755']);

/**
 * Whether `<prefix>AGENTS.md` is a regular file blob in `targetGitTreeOid`.
 *
 * `git show <oid>:<path>` alone cannot answer that: it exits 0 for a directory too (printing
 * the raw `tree <oid>:<path>` listing plus the entry names) and for a symlink (printing the
 * link target), so either shape would be injected into the prompt as if it were the
 * document. `ls-tree` classifies the entry first: only a `blob` with mode `100644` or
 * `100755` is `AGENTS.md`; a `040000 tree` directory, a `120000` symlink or a missing path
 * all mean the tree has no document.
 */
function agentsMdIsBlobInGitTree(repoRoot, targetGitTreeOid, prefix) {
  const gitPath = `${prefix}${AGENTS_MD_NAME}`;
  // `--full-tree` keeps the pathspec repository-relative: `repoRoot` may be a subdirectory
  // of the work tree, where a bare `ls-tree` would resolve `pkg/AGENTS.md` to
  // `pkg/pkg/AGENTS.md` and report the document absent.
  const result = neutralGit(repoRoot, ['ls-tree', '--full-tree', targetGitTreeOid, '--', gitPath]);
  if (result === undefined || result.status !== 0) return false;
  const text = Buffer.isBuffer(result.stdout) ? result.stdout.toString('utf8') : String(result.stdout ?? '');
  for (const line of text.split('\n')) {
    if (line.length === 0) continue;
    // `<mode> SP <type> SP <object> TAB <path>`
    const tab = line.indexOf('\t');
    if (tab < 0) continue;
    if (line.slice(tab + 1) !== gitPath) continue;
    const [mode, type] = line.slice(0, tab).trim().split(/\s+/);
    if (type === 'blob' && AGENTS_MD_BLOB_MODES.has(mode ?? '')) return true;
  }
  return false;
}

/** The raw bytes of `AGENTS.md` in `targetGitTreeOid` at `prefix`, or undefined when absent. */
function readAgentsFromGitTree(repoRoot, targetGitTreeOid, prefix) {
  // A directory or symlink at that path is not the document: classify the entry before
  // reading it, so `show` only ever returns a real file's bytes.
  if (!agentsMdIsBlobInGitTree(repoRoot, targetGitTreeOid, prefix)) return undefined;
  // `show <tree>:<path>` reads the historical blob: an absent file is a non-zero status,
  // never a fall back to the working tree's copy.
  const result = neutralGit(repoRoot, ['show', `${targetGitTreeOid}:${prefix}${AGENTS_MD_NAME}`]);
  if (result === undefined || result.status !== 0) return undefined;
  return Buffer.isBuffer(result.stdout) ? result.stdout : Buffer.from(result.stdout ?? '');
}

/**
 * Read AGENTS.md for a rewound work tree from `targetGitTreeOid` instead of the live disk.
 *
 * The repository's own `AGENTS.md` comes from the git tree — the state the working tree is
 * being restored to — so a rewind's system prompt describes the target revision, even when
 * the restore has not run yet or the file has since been edited or deleted. A tree without
 * an `AGENTS.md` has none: the working tree's copy is never substituted for it. Ancestor
 * `AGENTS.md` files above `repoRoot` live outside the repository and are read from disk, up
 * to {@link MAX_ANCESTOR_DEPTH} of them, within the same {@link AGENTS_MD_TOTAL_BYTE_CAP}
 * byte budget. The returned order and shape match {@link discoverAgentsDocs}: outermost
 * ancestor first, the repository's own document last.
 *
 * @param {string} repoRoot work tree whose `AGENTS.md` is read from the tree.
 * @param {string} targetGitTreeOid hex tree OID (40–64 hex characters).
 * @param {{ maxAncestorDepth?: number, totalByteCap?: number }} [options]
 */
export function discoverAgentsDocsForGitTree(repoRoot, targetGitTreeOid, options = {}) {
  if (typeof targetGitTreeOid !== 'string' || !GIT_TREE_OID.test(targetGitTreeOid)) {
    throw new Error(`invalid git tree oid: ${String(targetGitTreeOid)}`);
  }
  const cap = Number.isFinite(options?.totalByteCap)
    ? Math.max(0, Math.trunc(options.totalByteCap))
    : AGENTS_MD_TOTAL_BYTE_CAP;
  const maxDepth = Number.isFinite(options?.maxAncestorDepth)
    ? Math.max(0, Math.trunc(options.maxAncestorDepth))
    : MAX_ANCESTOR_DEPTH;
  const docs = [];
  let remaining = cap;
  const root = typeof repoRoot === 'string' && repoRoot.length > 0 ? repoRoot : undefined;
  if (root !== undefined) {
    // The repository's own AGENTS.md: from the git tree, never from the working tree.
    const prefix = gitRepoPrefix(root);
    if (prefix !== undefined && remaining > 0) {
      const bytes = readAgentsFromGitTree(root, targetGitTreeOid, prefix);
      if (bytes !== undefined) {
        const kept = truncateUtf8(bytes, remaining);
        const truncated = kept.length < bytes.length;
        remaining -= kept.length;
        docs.push({
          path: path.join(root, AGENTS_MD_NAME),
          text: Buffer.from(kept).toString('utf8'),
          truncated,
        });
      }
    }
    // Ancestors above the work tree: outside the repository, so read from disk.
    let cursor = path.dirname(path.resolve(root));
    for (let depth = 1; depth <= maxDepth && cursor !== null; depth += 1) {
      if (remaining > 0) {
        const candidate = path.join(cursor, AGENTS_MD_NAME);
        try {
          const stat = fsSync.statSync(candidate);
          if (stat.isFile()) {
            const bytes = fsSync.readFileSync(candidate);
            const kept = truncateUtf8(bytes, remaining);
            const truncated = kept.length < bytes.length;
            remaining -= kept.length;
            docs.push({
              path: candidate,
              text: Buffer.from(kept).toString('utf8'),
              truncated,
            });
          }
        } catch {
          /* missing or unreadable guidance is skipped */
        }
      }
      const parent = path.dirname(cursor);
      cursor = parent === cursor ? null : parent;
    }
  }
  docs.reverse();
  return docs;
}

/**
 * Append repository guidance read from `targetGitTreeOid` (plus disk ancestors) to `base`,
 * exactly as {@link composeSystemPrompt} does for the live working tree.
 */
export function composeSystemPromptForGitTree(base, repoRoot, targetGitTreeOid, loadAgentsMd = true) {
  if (!loadAgentsMd) return base;
  const section = composeAgentsSection(discoverAgentsDocsForGitTree(repoRoot, targetGitTreeOid));
  if (section === undefined) return base;
  return `${base}\n\n${section}`;
}

/** Insert the progress-updates block after the core operating rules, before Specialists. */
export function withProgressUpdates(base) {
  const anchor = '\n\nSpecialists:';
  const index = base.indexOf(anchor);
  if (index === -1) return `${base}\n\n${PROGRESS_UPDATES}`;
  return `${base.slice(0, index)}\n\n${PROGRESS_UPDATES}${base.slice(index)}`;
}
