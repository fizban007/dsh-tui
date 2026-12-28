/**
 * Pure, subprocess-free semantic comparison of Git index (DIRC) files.
 *
 * A `git status`/`git diff` refresh rewrites an index's stat cache (`ctime`/`mtime`,
 * `dev`, `ino`, `uid`, `gid`, entry size) and volatile cache extensions without
 * changing what is staged. Comparing raw index bytes therefore reports a false
 * mutation whenever a worker's overlay index or the live index had only a stat
 * refresh. This module parses DIRC v2/v3/v4 bytes directly and compares only the
 * semantic state: entries (path, mode, OID, stage, assume-unchanged, intent-to-add,
 * skip-worktree), the `REUC` resolve-undo payload, and the object format.
 *
 * Everything is fail-closed: truncated/malformed buffers, unsupported versions,
 * checksum mismatches, split indexes (`link`), and unknown non-cache extensions all
 * return `{ equal: false, reason }` instead of being treated as equal. The fast path
 * treats byte-identical buffers as equal without parsing them, so a corrupt index
 * that did not change is still equal to itself.
 */
import { createHash } from 'node:crypto';

const DIRC_MAGIC = Buffer.from('DIRC', 'latin1');
const HASH_BYTES = { sha1: 20, sha256: 32 };
/** Cache/volatile index extensions whose bytes carry no semantic state. */
const CACHE_EXTENSIONS = new Set(['TREE', 'UNTR', 'FSMN', 'EOIE', 'IEOT', 'sdir']);
/** Base entry layout before the object id: stat cache (36 bytes) + mode (4 bytes). */
const ENTRY_FIXED_BYTES = 40;
const ENTRY_FLAGS_BYTES = 2;

/**
 * @typedef {'sha1' | 'sha256'} GitObjectFormat
 * @typedef {{ path: Buffer, mode: number, oid: Buffer, stage: number, assumeUnchanged: boolean, intentToAdd: boolean, skipWorktree: boolean }} SemanticGitIndexEntry
 * @typedef {{ objectFormat?: GitObjectFormat }} GitIndexCompareOptions
 * @typedef {{ ok: true, reason?: undefined, version: 2 | 3 | 4, objectFormat: GitObjectFormat, entries: SemanticGitIndexEntry[], resolveUndo: Buffer } | { ok: false, reason: string, version?: undefined, objectFormat?: undefined, entries?: undefined, resolveUndo?: undefined }} ParsedGitIndex
 */

/**
 * Whether `buffer`'s trailing hash matches the body before it for `format`.
 * @param {Buffer} buffer
 * @param {GitObjectFormat} format
 * @returns {boolean}
 */
function checksumMatches(buffer, format) {
  const hashBytes = HASH_BYTES[format];
  if (buffer.length < hashBytes) return false;
  const bodyEnd = buffer.length - hashBytes;
  const digest = createHash(format).update(buffer.subarray(0, bodyEnd)).digest();
  return buffer.subarray(bodyEnd).equals(digest);
}

/**
 * Decode one Git v4 path prefix-compression varint at `start`.
 *
 * Git's index v4 uses the same biased offset encoding as pack OFS_DELTA: each
 * continuation adds one before shifting seven bits. Returns `undefined` when the
 * encoding is truncated or overflows.
 * @param {Buffer} buffer
 * @param {number} start
 * @param {number} end exclusive byte limit (start of trailing checksum)
 * @returns {{ value: number, next: number } | undefined}
 */
function readV4Varint(buffer, start, end) {
  if (start >= end) return undefined;
  let cursor = start;
  let byte = buffer[cursor++];
  let value = byte & 0x7f;
  let groups = 0;
  while ((byte & 0x80) !== 0) {
    if (cursor >= end || groups >= 8) return undefined;
    byte = buffer[cursor++];
    value = (value + 1) * 128 + (byte & 0x7f);
    groups += 1;
    if (!Number.isSafeInteger(value)) return undefined;
  }
  return { value, next: cursor };
}

/**
 * Parse one Git index buffer into its semantic fields.
 *
 * @param {Buffer} buffer raw `.git/index` bytes
 * @param {GitIndexCompareOptions} [options]
 * @returns {ParsedGitIndex}
 */
export function parseGitIndexSemantics(buffer, options = undefined) {
  if (!Buffer.isBuffer(buffer)) return { ok: false, reason: 'invalid-input' };
  if (buffer.length < 12) return { ok: false, reason: 'truncated-header' };
  if (!buffer.subarray(0, 4).equals(DIRC_MAGIC)) return { ok: false, reason: 'bad-magic' };
  const version = buffer.readUInt32BE(4);
  if (version !== 2 && version !== 3 && version !== 4) {
    return { ok: false, reason: 'unsupported-version' };
  }
  const requestedFormat = options?.objectFormat;
  if (requestedFormat !== undefined) {
    if (requestedFormat !== 'sha1' && requestedFormat !== 'sha256') {
      return { ok: false, reason: 'invalid-object-format' };
    }
    if (!checksumMatches(buffer, requestedFormat)) {
      return { ok: false, reason: 'bad-checksum' };
    }
  }
  /** @type {GitObjectFormat} */
  let format;
  if (requestedFormat !== undefined) {
    format = requestedFormat;
  } else {
    const candidates = [];
    if (checksumMatches(buffer, 'sha1')) candidates.push('sha1');
    if (checksumMatches(buffer, 'sha256')) candidates.push('sha256');
    if (candidates.length === 0) return { ok: false, reason: 'bad-checksum' };
    if (candidates.length > 1) return { ok: false, reason: 'ambiguous-checksum' };
    format = /** @type {GitObjectFormat} */ (candidates[0]);
  }
  const hashBytes = HASH_BYTES[format];
  if (buffer.length < 12 + hashBytes) return { ok: false, reason: 'truncated' };
  const dataEnd = buffer.length - hashBytes;
  const entryCount = buffer.readUInt32BE(8);
  // Every entry is larger than its fixed header, so a count exceeding the remaining
  // bytes is truncated; this also bounds malformed counts before the loop.
  if (entryCount > dataEnd) return { ok: false, reason: 'truncated' };

  /** @type {SemanticGitIndexEntry[]} */
  const entries = [];
  let sawEmptyPath = false;
  let offset = 12;
  /** @type {Buffer} */
  let previousPath = Buffer.alloc(0);
  for (let index = 0; index < entryCount; index += 1) {
    const entryStart = offset;
    if (dataEnd - offset < ENTRY_FIXED_BYTES + hashBytes + ENTRY_FLAGS_BYTES) {
      return { ok: false, reason: 'truncated-entry' };
    }
    // Stat-cache fields ctime/mtime/dev/ino/uid/gid/size occupy the first 36 bytes;
    // only mode (bytes 24..27) is semantic.
    const mode = buffer.readUInt32BE(offset + 24);
    const oidStart = offset + ENTRY_FIXED_BYTES;
    const oid = Buffer.from(buffer.subarray(oidStart, oidStart + hashBytes));
    offset = oidStart + hashBytes;
    const flags = buffer.readUInt16BE(offset);
    offset += ENTRY_FLAGS_BYTES;
    if (version === 2 && (flags & 0x4000) !== 0) {
      return { ok: false, reason: 'extended-flags-in-v2' };
    }
    let intentToAdd = false;
    let skipWorktree = false;
    if ((flags & 0x4000) !== 0) {
      if (dataEnd - offset < 2) return { ok: false, reason: 'truncated-entry' };
      const extendedFlags = buffer.readUInt16BE(offset);
      offset += 2;
      skipWorktree = (extendedFlags & 0x4000) !== 0;
      intentToAdd = (extendedFlags & 0x2000) !== 0;
    }
    /** @type {Buffer} */
    let path;
    if (version === 4) {
      const varint = readV4Varint(buffer, offset, dataEnd);
      if (varint === undefined) return { ok: false, reason: 'malformed-path' };
      if (varint.value > previousPath.length) return { ok: false, reason: 'malformed-path' };
      offset = varint.next;
      const nul = buffer.indexOf(0, offset);
      if (nul === -1 || nul >= dataEnd) return { ok: false, reason: 'truncated-entry' };
      const suffix = buffer.subarray(offset, nul);
      path = Buffer.concat([previousPath.subarray(0, previousPath.length - varint.value), suffix]);
      offset = nul + 1;
    } else {
      const nul = buffer.indexOf(0, offset);
      if (nul === -1 || nul >= dataEnd) return { ok: false, reason: 'truncated-entry' };
      path = Buffer.from(buffer.subarray(offset, nul));
      const pathEnd = nul + 1;
      // DIRC v2/v3 pads each entry with NUL bytes to an 8-byte boundary from its start
      // (the v3 extended-flags field is part of the entry before the path).
      const next = entryStart + Math.ceil((pathEnd - entryStart) / 8) * 8;
      if (next > dataEnd) return { ok: false, reason: 'truncated-entry' };
      for (let padding = pathEnd; padding < next; padding += 1) {
        if (buffer[padding] !== 0) return { ok: false, reason: 'malformed-padding' };
      }
      offset = next;
    }
    // A real split-index main file stores shared entries with empty paths and names the
    // shared index in its `link` extension; the extension check below turns that into
    // `split-index`. An empty path in an ordinary index is malformed (checked after the
    // extension scan).
    if (path.length === 0) sawEmptyPath = true;
    entries.push({
      path,
      mode,
      oid,
      stage: (flags >> 12) & 0x3,
      assumeUnchanged: (flags & 0x8000) !== 0,
      intentToAdd,
      skipWorktree,
    });
    previousPath = path;
  }

  /** @type {Buffer[]} */
  const resolveUndoParts = [];
  while (offset < dataEnd) {
    if (dataEnd - offset < 8) return { ok: false, reason: 'malformed-extension' };
    const signature = buffer.subarray(offset, offset + 4).toString('latin1');
    const payloadSize = buffer.readUInt32BE(offset + 4);
    const payloadStart = offset + 8;
    const payloadEnd = payloadStart + payloadSize;
    if (payloadEnd > dataEnd) return { ok: false, reason: 'malformed-extension' };
    if (signature === 'REUC') {
      resolveUndoParts.push(Buffer.from(buffer.subarray(payloadStart, payloadEnd)));
    } else if (signature === 'link') {
      return { ok: false, reason: 'split-index' };
    } else if (!CACHE_EXTENSIONS.has(signature)) {
      return { ok: false, reason: `unknown-extension:${signature}` };
    }
    offset = payloadEnd;
  }
  if (offset !== dataEnd) return { ok: false, reason: 'malformed-trailing-bytes' };
  if (sawEmptyPath) return { ok: false, reason: 'malformed-path' };
  return {
    ok: true,
    version: /** @type {2 | 3 | 4} */ (version),
    objectFormat: format,
    entries,
    resolveUndo: resolveUndoParts.length === 0
      ? Buffer.alloc(0)
      : (resolveUndoParts.length === 1 ? resolveUndoParts[0] : Buffer.concat(resolveUndoParts)),
  };
}

/**
 * Whether two Git index buffers are semantically equal, ignoring stat-cache fields and
 * cache extensions, while including entries, semantic flags, REUC resolve-undo and the
 * object format. Byte-identical buffers are equal immediately; anything the parser cannot
 * prove equal fails closed.
 *
 * @param {Buffer} aBuf
 * @param {Buffer} bBuf
 * @param {GitIndexCompareOptions} [options]
 * @returns {{ equal: true } | { equal: false, reason: string }}
 */
export function semanticGitIndexesEqual(aBuf, bBuf, options = undefined) {
  if (!Buffer.isBuffer(aBuf) || !Buffer.isBuffer(bBuf)) {
    return { equal: false, reason: 'invalid-input' };
  }
  if (aBuf.equals(bBuf)) return { equal: true };
  const left = parseGitIndexSemantics(aBuf, options);
  if (!left.ok) return { equal: false, reason: left.reason ?? 'unknown' };
  const right = parseGitIndexSemantics(bBuf, options);
  if (!right.ok) return { equal: false, reason: right.reason ?? 'unknown' };
  if (left.objectFormat !== right.objectFormat) {
    return { equal: false, reason: 'object-format-differs' };
  }
  if (left.entries.length !== right.entries.length) {
    return { equal: false, reason: 'entries-differ' };
  }
  for (let index = 0; index < left.entries.length; index += 1) {
    const a = left.entries[index];
    const b = right.entries[index];
    if (a.mode !== b.mode
      || a.stage !== b.stage
      || a.assumeUnchanged !== b.assumeUnchanged
      || a.intentToAdd !== b.intentToAdd
      || a.skipWorktree !== b.skipWorktree
      || !a.oid.equals(b.oid)
      || !a.path.equals(b.path)) {
      return { equal: false, reason: 'entries-differ' };
    }
  }
  if (!left.resolveUndo.equals(right.resolveUndo)) {
    return { equal: false, reason: 'resolve-undo-differs' };
  }
  return { equal: true };
}
