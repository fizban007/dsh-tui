/**
 * Symlink containment helpers shared by the overlay workspace (`workspaces.js`) and the
 * sibling merge (`merge.js`).
 *
 * A repository can hold symlinks — ones it already had, or ones a sibling worker created
 * in its overlay — that point outside the repository. Every path a worker's change is
 * applied to therefore has to be checked against the canonical repository root before it
 * is read or written: a link in the middle of the path, or at the destination itself,
 * must never redirect a write (or a read) outside the repository.
 */
import fs from 'node:fs';
import path from 'node:path';

/** A symlink chain longer than this is treated as a loop: stop rather than spin. */
export const MAX_SYMLINK_HOPS = 40;

/**
 * Whether `candidate` lies inside `root` — strictly, unless `allowEqual` says the root
 * itself counts (a shell `cwd` of `.`). Both paths must already be absolute.
 * @param {string} root
 * @param {string} candidate
 * @param {boolean} [allowEqual]
 * @returns {boolean}
 */
export function isInsideRoot(root, candidate, allowEqual = false) {
  const rel = path.relative(root, candidate);
  if (rel === '') return allowEqual;
  if (path.isAbsolute(rel)) return false;
  return rel !== '..' && !rel.startsWith(`..${path.sep}`);
}

/**
 * Whether a segment names Git metadata, matching Git's `protectNTFS` rules: strip an NTFS
 * alternate data stream suffix (`:...`), ignore trailing dots and spaces (`.git.`, `.git `),
 * and match both `.git` and the 8.3 short alias `git~1` case-insensitively.
 * Mirrors `flare-code/src/safety.rs` (`is_git_segment`).
 * @param {string} segment
 * @returns {boolean}
 */
export function isGitSegment(segment) {
  if (typeof segment !== 'string' || segment.length === 0) return false;
  const beforeColon = segment.split(':')[0] ?? '';
  const trimmedEnd = beforeColon.replace(/[. ]+$/u, '');
  const lower = trimmedEnd.toLowerCase();
  return lower === '.git' || lower === 'git~1';
}

/**
 * Whether any component of `rel` names Git metadata (including aliases).
 * @param {string} rel
 * @returns {boolean}
 */
export function containsGitComponent(rel) {
  if (typeof rel !== 'string' || rel.length === 0) return false;
  return rel.split(/[\\/]+/u).some(isGitSegment);
}

/** Whether a filesystem error means the path component does not exist yet. */
function isMissingPathError(error) {
  if (error === null || typeof error !== 'object') return false;
  const code = /** @type {{ code?: unknown }} */ (error).code;
  return code === 'ENOENT' || code === 'ENOTDIR';
}

/**
 * Only `ENOENT`/`ENOTDIR` mean "does not exist yet"; any other lstat failure
 * (`ENAMETOOLONG`, `EACCES`, `ELOOP`, …) must fail closed instead of being
 * mistaken for a missing component.
 * @param {string} target
 * @returns {import('node:fs').Stats | undefined}
 */
function lstatSyncOrUndefined(target) {
  try {
    return fs.lstatSync(target);
  } catch (error) {
    if (isMissingPathError(error)) return undefined;
    throw error;
  }
}

/**
 * The real path `targetPath` names, even when its tail does not exist yet: walk up to the
 * deepest existing ancestor, `realpathSync` it, and append the missing segments.
 *
 * Symlinks — a dangling one included — are followed hop by hop, so a link pointing outside
 * the repository resolves to the outside path it names instead of to its own path inside
 * the repository. That is what lets the containment checks see through a symlink that
 * would otherwise make an external path look local.
 *
 * A symlink **loop** (`a -> b -> a`, or a link that points at itself) has no real path to
 * name: the walk returns `undefined` instead of the lexical path, which would look inside
 * the repository. Every caller treats that as "cannot be placed", so a write through a
 * loop is blocked rather than silently landing in the overlay and vanishing at apply time.
 * @param {string} targetPath
 * @param {number} [hops]
 * @param {Set<string>} [seen] paths already being resolved up the link chain (loop guard)
 * @returns {string | undefined}
 */
export function canonicalizeExisting(targetPath, hops = 0, seen = new Set()) {
  const absolute = path.resolve(targetPath);
  if (hops > MAX_SYMLINK_HOPS) return undefined;
  if (seen.has(absolute)) return undefined;
  seen.add(absolute);
  /** @type {string[]} */
  const tail = [];
  let current = absolute;
  for (;;) {
    let stat;
    try {
      stat = lstatSyncOrUndefined(current);
    } catch (error) {
      // A symlink loop encountered by the kernel (`ELOOP`) has no real path to name:
      // report it as unresolvable (callers treat `undefined` as escaping / blocked).
      if (error !== null && typeof error === 'object' && /** @type {{ code?: unknown }} */ (error).code === 'ELOOP') {
        return undefined;
      }
      throw error;
    }
    if (stat === undefined) {
      const parent = path.dirname(current);
      if (parent === current) return absolute;
      tail.push(path.basename(current));
      current = parent;
      continue;
    }
    if (stat.isSymbolicLink()) {
      let link;
      try {
        link = fs.readlinkSync(current);
      } catch (error) {
        const code = error !== null && typeof error === 'object' ? /** @type {{ code?: unknown }} */ (error).code : undefined;
        if (code === 'ELOOP') return undefined;
        if (!isMissingPathError(error)) throw error;
        link = undefined;
      }
      if (link === undefined) return undefined;
      const resolved = path.isAbsolute(link) ? link : path.resolve(path.dirname(current), link);
      const joined = tail.length === 0 ? resolved : path.resolve(resolved, ...tail.slice().reverse());
      // A link that resolves to the very path being resolved points at itself: a loop.
      if (joined === absolute) return undefined;
      return canonicalizeExisting(joined, hops + 1, seen);
    }
    let base;
    try {
      base = fs.realpathSync(current);
    } catch (error) {
      const code = error !== null && typeof error === 'object' ? /** @type {{ code?: unknown }} */ (error).code : undefined;
      if (code === 'ELOOP') return undefined;
      if (!isMissingPathError(error)) throw error;
      return tail.length === 0 ? current : path.join(current, ...tail.slice().reverse());
    }
    return tail.length === 0 ? base : path.join(base, ...tail.reverse());
  }
}

/**
 * Resolve a symlink whose logical place inside the repository is `logical` (its bytes live
 * at `linkPath`, which may be in the upper layer): a relative target is resolved against the
 * link's logical directory, then the remaining path segments are appended.
 *
 * `undefined` when the link chain loops (see {@link canonicalizeExisting}).
 * @param {string} logical
 * @param {string} linkPath
 * @param {string[]} rest
 * @returns {string | undefined}
 */
export function followLogicalLink(logical, linkPath, rest) {
  let link;
  try {
    link = fs.readlinkSync(linkPath);
  } catch (error) {
    if (!isMissingPathError(error)) throw error;
    return canonicalizeExisting(logical);
  }
  const resolved = path.isAbsolute(link) ? link : path.resolve(path.dirname(logical), link);
  const candidate = rest.length === 0 ? resolved : path.resolve(resolved, ...rest);
  return canonicalizeExisting(candidate);
}

/**
 * Whether a write to `rel` inside `canonicalRoot` would land outside it: an existing
 * symlink on the way (or, with `includeDestination`, the destination itself) redirects the
 * write. A change's own symlink is created after its destination is removed, so replacing
 * a link only needs its parent checked (`includeDestination = false`).
 *
 * A path that cannot be resolved at all — a symlink loop (`a -> b -> a`) has no real path
 * to place a write at — counts as escaping: the change is blocked rather than written to a
 * location nobody can name.
 * @param {string} canonicalRoot canonical (real) path of the repository root
 * @param {string} rel path relative to `canonicalRoot`
 * @param {boolean} [includeDestination]
 * @returns {boolean}
 */
export function writeEscapesRepo(canonicalRoot, rel, includeDestination = true) {
  try {
    const dest = path.join(canonicalRoot, rel);
    const parent = canonicalizeExisting(path.dirname(dest));
    if (parent === undefined || !isInsideRoot(canonicalRoot, parent, true)) return true;
    if (!includeDestination) return false;
    const resolved = canonicalizeExisting(dest);
    return resolved === undefined || !isInsideRoot(canonicalRoot, resolved);
  } catch {
    // Fail closed: an unresolvable component (ENAMETOOLONG, EACCES, ELOOP, …) may be a
    // symlink escape the kernel would still follow, so the write is blocked.
    return true;
  }
}
