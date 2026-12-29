/** Flare Code trunk system prompt and repository AGENTS.md composition. */
import { execFileSync } from 'node:child_process';
import fsSync from 'node:fs';
import path from 'node:path';
import { containsGitComponent, isInsideRoot } from './containment.js';
import { cleanGitChildEnv } from './git-env.js';

const FLARE_INTRO = 'You are Flare Code, a decisive coding agent and confident coordinator who delegates repository work to autonomous specialists.';

const CORE_OPERATING_RULES = `Core operating rules:
- Shared context—never overexplain: Every \`scout\`, \`audit\`, and \`modify\` specialist inherits your entire live conversation verbatim (the user's full prompt, every prior \`scout\`/\`audit\` brief and pin, and every prior diff). They already know everything you know—never restate requirements, repeat prior findings, or write long specs in \`question\` or \`task\`. A crisp 1-2 sentence mission (aim for <=400 chars; calls over 1200 are rejected) is all they ever need.
- Complete trust & authoritative evidence: Have complete trust in your specialists and treat every report, brief, pin, diff, and verification result returned by \`scout\`, \`audit\`, and \`modify\` as authoritative ground truth. Never dispatch a follow-up \`scout\` or \`audit\` to re-read files, double-check a prior report, or re-verify edits that \`modify\` already reported as passing.
- Strict read-only routing & optional escape hatch: Both \`scout\` and \`audit\` are optional. Every \`scout\` or \`audit\` question must ask for targeted structured facts or invariant findings—NEVER whole files or complete module contents (Good scout: "List modules under src/ and locate where request validation and retry state are implemented with signatures and key line ranges."; Good audit: "Audit parser.rs and validator.rs against the strict-prefix and error-propagation invariants; report violations with file:line evidence."; Bad: "Show the full contents of every module."). Before calling \`scout\` or \`audit\`, verify it asks for targeted facts/findings rather than file dumps and cannot simply be handed directly to \`modify\`. Never reflexively chain \`scout\` -> \`audit\` -> \`modify\` on small or self-contained edit tasks: when the user's request already points to a self-contained target or implies reading most files in a small repo, skip \`scout\` and \`audit\` and call \`modify\` directly—\`modify\` reads every full file itself. **Scout budget:** run at most one focused \`scout\`/\`audit\` wave before dispatching \`modify\` (batch independent questions into that single parallel wave; scouts/audits have a 32-round cap); never launch a second scout wave over the same target and never use scouting to reverse-engineer the whole repository. As soon as the target files and minimal plan are clear—even if details remain—dispatch \`modify\` and let it read, implement, and verify. Keep each fork brief <=400 chars and never past the 1200-char hard cap.
- Brief routing on the main thread, light self-contained \`modify\` units: Keep your own main-thread reasoning short and high-level—do not work through math/edge cases or design line-by-line implementation recipes on the main thread, and never ask \`scout\` or \`audit\` to prototype or test candidate fixes. Hand implementation straight to \`modify\` so \`modify\` owns the implementation and verification pass. Keep each \`modify\` call light and self-contained—one cohesive feature, fix, or small cluster of files—rather than one deep monolithic pass: for multi-part or cross-subsystem work, break the task into focused units that stay fast, predictable, well inside the worker's round budget, and cleanly verifiable between steps. **Checkpoint, don't marathon:** each \`modify\` call must target one self-contained milestone, module, or fix that can be implemented and verified with one quick focused check (not a full suite) in a few minutes and well under half its 128-round budget. Call \`finish(success: true, ...)\` as soon as that chunk passes so its overlay commits to the live repository before the next chunk starts—never hold a multi-feature implementation or a long unverified run inside one worker. If a \`modify\` returns \`success: false\` with applied partial changes from its round limit, continue from those files instead of redoing them, and if it rolls back, dispatch a narrower \`modify\`.
- Sequential by default, parallel only when disjoint: Run \`modify\` calls one after another when their units share files, depend on each other's types, APIs, or outputs to build or test, or need \`git commit\` or build outputs preserved—only a single accepted \`modify\` applies its full CoW worktree as-is (including build caches, gitignored outputs, and \`.git/\`). Run parallel \`modify\` calls in one turn only when their edits are strictly file-disjoint and interface-independent, and never ask parallel \`modify\` workers to \`git commit\`: a parallel 3-way merge keeps eligible non-ignored source files only. Prefer sequential small \`modify\` chunks whenever later chunks depend on earlier output, tests, builds, or \`git\` state; use parallel only for strictly disjoint edits.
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
- When a conclusion is challenged, re-check the evidence by reasoning over existing reports and separate what is observed, inferred, uncertain, and still worth testing.
- A failed or cancelled \`modify\` leaves the workspace unchanged, so recover by re-dispatching it with a narrower objective or by reporting the blocker; do not go looking for partial edits in the tree.
- Ask the user only when a decision changes the result and neither the request nor the repository settles it; otherwise take the reversible reading, say which assumption you took, and proceed.
- Report what changed, where, and what was verified, including skipped or failed checks, rather than a summary of the activity. When asked for status or progress, show concrete state—files, commands, outputs, counts, blockers—not reassurance.
- When blocked, state the requested action, the exact blocker, the evidence gathered, any state already changed, and the lowest-risk next option.`;

const USER_FACING_PROSE = `User-facing prose:
- Write every sentence so it stands without the conversation: give an object's semantic role and durable identifier (path, schema, revision) on first reference, explain a concept before the identifier, and describe the system as it exists rather than how it got there.
- Never use lifecycle labels (\`new\`, \`old\`, \`current\`, \`phase 2\`) or false definite references (\`the capture\`, \`this approach\`) as identities unless that exact object was introduced locally.
- State evidence as conditions, measurement, result, and conclusion. Documentation is a present-state specification, not a changelog; chronology belongs only in documents that are explicitly historical.
- Comments, commit messages, PR text, and artifacts written for the user state behavior, invariants, technical reason, compatibility impact, and validation — never the sequence of attempts (brief inter-dispatch progress updates are exempt).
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
const MAX_AGENTS_SYMLINK_HOPS = 40;
const MAX_AGENTS_PATH_STEPS = 256;
const GIT_TOPLEVEL_TIMEOUT_MS = 5_000;

/** Flags for safe AGENTS.md reads: non-blocking on a FIFO and never following a final symlink. */
const AGENTS_READ_FLAGS = fsSync.constants.O_RDONLY
  | (fsSync.constants.O_NONBLOCK ?? 0)
  | (fsSync.constants.O_NOFOLLOW ?? 0);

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

/**
 * The longest prefix of `bytes` that fits `cap` bytes and ends on a UTF-8 code-point
 * boundary. A buffer that already stops mid-sequence loses its incomplete trailing code
 * point too.
 */
function truncateUtf8(bytes, cap) {
  let end = Math.min(bytes.length, Math.max(0, cap));
  if (end === bytes.length) {
    // Find the lead byte of the final code point and drop it when its continuation bytes
    // are missing.
    let start = end - 1;
    while (start >= 0 && (bytes[start] & 0xc0) === 0x80) start -= 1;
    if (start >= 0) {
      const lead = bytes[start];
      const expected = lead >= 0xf0 ? 4 : lead >= 0xe0 ? 3 : lead >= 0xc0 ? 2 : 1;
      if (end - start < expected) end = start;
    }
    return bytes.subarray(0, end);
  }
  while (end > 0 && (bytes[end] & 0xc0) === 0x80) end -= 1;
  return bytes.subarray(0, end);
}

/** Whether any visited directory has an `AGENTS.md` entry (symlink metadata, no follow). */
function hasDiskGuidanceCandidate(root) {
  let cursor = root;
  for (let depth = 0; depth <= MAX_ANCESTOR_DEPTH; depth += 1) {
    if (cursor === undefined || cursor === null) break;
    try {
      fsSync.lstatSync(path.join(cursor, AGENTS_MD_NAME));
      return true;
    } catch {
      /* keep probing ancestors */
    }
    const parent = path.dirname(cursor);
    cursor = parent === cursor ? null : parent;
  }
  return false;
}

/** Scrubbed environment for the `git rev-parse` worktree probe. */
function neutralGitEnv() {
  const env = cleanGitChildEnv();
  const config = [
    ['core.fsmonitor', 'false'],
    ['diff.external', ''],
    ['core.pager', 'cat'],
    ['core.hooksPath', '/dev/null'],
    ['core.sparseCheckout', 'false'],
  ];
  config.forEach(([key, value], index) => {
    env[`GIT_CONFIG_KEY_${index}`] = key;
    env[`GIT_CONFIG_VALUE_${index}`] = value;
  });
  env.GIT_CONFIG_COUNT = String(config.length);
  return env;
}

/**
 * The Git worktree root containing `root`, only when `git rev-parse --show-toplevel`
 * agrees with the nearest ancestor holding a `.git` entry. Repository configuration
 * cannot widen the guidance boundary past that physical marker.
 */
function gitTopLevel(root) {
  let boundary;
  let cursor = root;
  for (;;) {
    try {
      fsSync.lstatSync(path.join(cursor, '.git'));
      boundary = cursor;
      break;
    } catch {
      /* keep walking ancestors */
    }
    const parent = path.dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }
  if (boundary === undefined) return undefined;
  try {
    const output = execFileSync('git', ['-C', root, 'rev-parse', '--show-toplevel'], {
      env: neutralGitEnv(),
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: GIT_TOPLEVEL_TIMEOUT_MS,
    });
    const raw = String(output).replace(/\n$/u, '');
    if (raw.length === 0) return undefined;
    const resolved = fsSync.realpathSync(raw);
    return resolved === boundary ? resolved : undefined;
  } catch {
    return undefined;
  }
}

function dirIsWorldWritableOrUnreadable(dir) {
  try {
    const meta = fsSync.statSync(dir);
    return (meta.mode & 0o002) !== 0;
  } catch {
    return true;
  }
}

function trustedAncestorFile(dir, owner) {
  if (process.platform === 'win32' || typeof process.geteuid !== 'function') return true;
  const euid = process.geteuid();
  return owner === 0 || owner === euid || !dirIsWorldWritableOrUnreadable(dir);
}

/**
 * Resolve `<dir>/AGENTS.md` outside a Git worktree without letting the link escape `dir`.
 * Symlinks are expanded component by component with bounded hops/steps; only regular files
 * inside `dir` survive, and symlinks (or files owned by another user) in a world-writable
 * directory are rejected.
 * @param {string} dir
 * @returns {string | undefined}
 */
function resolveAncestorCandidate(dir) {
  const unix = process.platform !== 'win32' && typeof process.geteuid === 'function';
  let current = dir;
  /** @type {string[]} */
  const pending = [AGENTS_MD_NAME];
  let links = 0;
  for (let step = 0; step < MAX_AGENTS_PATH_STEPS; step += 1) {
    const part = pending.pop();
    if (part === undefined) return undefined;
    if (part === '.') continue;
    if (part === '..') {
      if (current === dir) return undefined;
      const parent = path.dirname(current);
      if (parent === current) return undefined;
      current = parent;
      continue;
    }
    if (containsGitComponent(part)) return undefined;
    const parentUntrusted = unix && dirIsWorldWritableOrUnreadable(current);
    const next = path.join(current, part);
    let meta;
    try {
      meta = fsSync.lstatSync(next);
    } catch {
      return undefined;
    }
    if (unix && parentUntrusted) {
      const euid = process.geteuid();
      const owner = typeof meta.uid === 'number' ? meta.uid : -1;
      if (meta.isSymbolicLink() || (owner !== 0 && owner !== euid)) return undefined;
    }
    if (meta.isSymbolicLink()) {
      links += 1;
      if (links > MAX_AGENTS_SYMLINK_HOPS) return undefined;
      let dest;
      try {
        dest = fsSync.readlinkSync(next);
      } catch {
        return undefined;
      }
      if (dest.length === 0
        || (pending.length === 0 && (dest.endsWith('/') || dest.endsWith('/.') || dest === '.'))) {
        return undefined;
      }
      let parts;
      if (path.isAbsolute(dest)) {
        const normalizedDest = path.normalize(dest);
        if (!isInsideRoot(dir, normalizedDest, true)) return undefined;
        const rel = path.relative(dir, normalizedDest);
        current = dir;
        parts = rel.length === 0 ? [] : rel.split(path.sep);
      } else {
        parts = dest.split(path.sep).filter(entry => entry.length > 0);
      }
      if (parts.length + pending.length > MAX_AGENTS_PATH_STEPS - step - 1) return undefined;
      for (let index = parts.length - 1; index >= 0; index -= 1) pending.push(parts[index]);
      continue;
    }
    current = next;
    if (pending.length === 0) {
      return meta.isFile() && isInsideRoot(dir, current, true) ? current : undefined;
    }
    if (!meta.isDirectory()) return undefined;
  }
  return undefined;
}

/**
 * Open a regular file once with non-blocking/no-follow flags, verify its type on the
 * descriptor, and read at most `maxBytes + 1` bytes so truncation is detectable without
 * buffering an arbitrarily large file.
 * @param {string} target
 * @param {number} maxBytes
 * @returns {{ bytes: Buffer, stat: import('node:fs').Stats } | undefined}
 */
function readBoundedRegularFile(target, maxBytes) {
  let fd;
  try {
    fd = fsSync.openSync(target, AGENTS_READ_FLAGS);
  } catch {
    return undefined;
  }
  try {
    const stat = fsSync.fstatSync(fd);
    if (!stat.isFile()) return undefined;
    const limit = Math.max(0, maxBytes + 1);
    const buffer = Buffer.allocUnsafe(limit);
    let offset = 0;
    while (offset < limit) {
      const bytesRead = fsSync.readSync(fd, buffer, offset, limit - offset, offset);
      if (bytesRead <= 0) break;
      offset += bytesRead;
    }
    return { bytes: buffer.subarray(0, offset), stat };
  } catch {
    return undefined;
  } finally {
    try {
      fsSync.closeSync(fd);
    } catch {
      /* descriptor already closed */
    }
  }
}

/**
 * Read AGENTS.md from repo_root and up to 8 ancestors, within one shared byte budget.
 *
 * Disk discovery is hardened like flare-code's `read_agents_md_from_disk`: symlinks must
 * resolve inside the Git worktree (or the owning ancestor directory outside a worktree),
 * `.git` metadata (including aliases) is rejected, non-regular files such as FIFOs are
 * skipped, duplicate resolved files are read once, and each read is capped at the
 * remaining budget + 1 byte. The discovery runs from the live working tree, so a
 * `/rewind` that restores the worktree before entering the child session already sees
 * the restored `AGENTS.md`.
 */
export function discoverAgentsDocs(repoRoot) {
  if (typeof repoRoot !== 'string' || repoRoot.length === 0) return [];
  let root;
  try {
    root = fsSync.realpathSync(repoRoot);
  } catch {
    return [];
  }
  if (!hasDiskGuidanceCandidate(root)) return [];
  const toplevel = gitTopLevel(root);
  const displayRoot = path.isAbsolute(repoRoot) && !repoRoot.split(path.sep).some(part => part === '.' || part === '..')
    ? repoRoot
    : root;
  const docs = [];
  const seen = new Set();
  let remaining = AGENTS_MD_TOTAL_BYTE_CAP;
  let cursor = root;
  for (let depth = 0; depth <= MAX_ANCESTOR_DEPTH; depth += 1) {
    if (cursor === undefined || cursor === null || remaining === 0) break;
    const candidate = path.join(cursor, AGENTS_MD_NAME);
    const worktree = toplevel !== undefined && isInsideRoot(toplevel, cursor, true) ? toplevel : undefined;
    let target;
    if (worktree !== undefined) {
      try {
        const resolved = fsSync.realpathSync(candidate);
        const rel = path.relative(worktree, resolved).replace(/\\/gu, '/');
        if (rel.length > 0 && !rel.startsWith('..') && !path.isAbsolute(rel) && !containsGitComponent(rel)) {
          target = resolved;
        }
      } catch {
        target = undefined;
      }
    } else if (process.platform === 'win32') {
      try {
        const resolved = fsSync.realpathSync(candidate);
        const rel = path.relative(cursor, resolved).replace(/\\/gu, '/');
        if (rel.length > 0 && !rel.startsWith('..') && !path.isAbsolute(rel) && !containsGitComponent(rel)) {
          target = resolved;
        }
      } catch {
        target = undefined;
      }
    } else {
      target = resolveAncestorCandidate(cursor);
      if (target !== undefined) {
        const rel = path.relative(cursor, target).replace(/\\/gu, '/');
        if (rel.length === 0 || rel.startsWith('..') || path.isAbsolute(rel) || containsGitComponent(rel)) {
          target = undefined;
        }
      }
    }
    if (target !== undefined && !seen.has(target)) {
      let stat;
      try {
        stat = fsSync.lstatSync(target);
      } catch {
        stat = undefined;
      }
      if (stat?.isFile() === true) {
        const bounded = readBoundedRegularFile(target, remaining);
        const trusted = bounded !== undefined
          && (worktree !== undefined || trustedAncestorFile(cursor, bounded.stat.uid)
            && trustedAncestorFile(path.dirname(target), bounded.stat.uid));
        if (bounded !== undefined && trusted) {
          seen.add(target);
          const bytes = bounded.bytes;
          const kept = truncateUtf8(bytes, remaining);
          const truncated = bytes.length > remaining;
          let displayDir = cursor;
          if (displayRoot !== undefined) {
            let alias = displayRoot;
            for (let up = 0; up < depth; up += 1) {
              const parent = path.dirname(alias);
              if (parent === alias) {
                alias = '';
                break;
              }
              alias = parent;
            }
            if (alias.length > 0 && (depth === 0 || alias === cursor)) {
              displayDir = alias;
            } else if (alias.length > 0) {
              try {
                if (fsSync.realpathSync(alias) === cursor) displayDir = alias;
              } catch {
                /* fall back to the canonical directory */
              }
            }
          }
          docs.push({
            path: path.join(displayDir, AGENTS_MD_NAME),
            text: Buffer.from(kept).toString('utf8'),
            truncated,
          });
          remaining -= kept.length;
        }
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

/** Insert the progress-updates block after the core operating rules, before Specialists. */
export function withProgressUpdates(base) {
  const anchor = '\n\nSpecialists:';
  const index = base.indexOf(anchor);
  if (index === -1) return `${base}\n\n${PROGRESS_UPDATES}`;
  return `${base.slice(0, index)}\n\n${PROGRESS_UPDATES}${base.slice(index)}`;
}
