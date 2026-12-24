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
 * @param {string} target
 * @returns {import('node:fs').Stats | undefined}
 */
function lstatSyncOrUndefined(target) {
  try {
    return fs.lstatSync(target);
  } catch {
    return undefined;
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
 * @param {string} targetPath
 * @param {number} [hops]
 * @returns {string}
 */
export function canonicalizeExisting(targetPath, hops = 0) {
  const absolute = path.resolve(targetPath);
  if (hops > MAX_SYMLINK_HOPS) return absolute;
  /** @type {string[]} */
  const tail = [];
  let current = absolute;
  for (;;) {
    const stat = lstatSyncOrUndefined(current);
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
      } catch {
        link = undefined;
      }
      if (link === undefined) return absolute;
      const resolved = path.isAbsolute(link) ? link : path.resolve(path.dirname(current), link);
      const joined = tail.length === 0 ? resolved : path.resolve(resolved, ...tail.slice().reverse());
      if (joined === absolute) return absolute;
      return canonicalizeExisting(joined, hops + 1);
    }
    let base;
    try {
      base = fs.realpathSync(current);
    } catch {
      return absolute;
    }
    return tail.length === 0 ? base : path.join(base, ...tail.reverse());
  }
}

/**
 * Resolve a symlink whose logical place inside the repository is `logical` (its bytes live
 * at `linkPath`, which may be in the upper layer): a relative target is resolved against the
 * link's logical directory, then the remaining path segments are appended.
 * @param {string} logical
 * @param {string} linkPath
 * @param {string[]} rest
 * @returns {string}
 */
export function followLogicalLink(logical, linkPath, rest) {
  let link;
  try {
    link = fs.readlinkSync(linkPath);
  } catch {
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
 * @param {string} canonicalRoot canonical (real) path of the repository root
 * @param {string} rel path relative to `canonicalRoot`
 * @param {boolean} [includeDestination]
 * @returns {boolean}
 */
export function writeEscapesRepo(canonicalRoot, rel, includeDestination = true) {
  const dest = path.join(canonicalRoot, rel);
  if (!isInsideRoot(canonicalRoot, canonicalizeExisting(path.dirname(dest)), true)) return true;
  return includeDestination && !isInsideRoot(canonicalRoot, canonicalizeExisting(dest));
}
