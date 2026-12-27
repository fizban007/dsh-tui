/**
 * Instance registry for the Emacs TUI bridge.
 *
 * The runtime directory and sidecars are deliberately private to the current user:
 * the directory is a real `0700` directory (never a symlink), sockets are `0600`,
 * and metadata is published atomically as `0600` JSON so Emacs never reads a
 * half-written sidecar. Stale sidecars from dead DSH processes are pruned while
 * live or foreign-owned instances are left untouched.
 */
import { chmodSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { randomBytes } from 'node:crypto'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'

export const METADATA_VERSION = 1

function hasUid() {
  return typeof process.getuid === 'function'
}

function positivePid(value) {
  return typeof value === 'number' && Number.isInteger(value) && value > 0
}

function nonEmptyString(value) {
  return typeof value === 'string' && value.length > 0
}

/**
 * Resolve the bridge runtime directory in precedence order:
 * config.runtimeDir, DSH_EMACS_RUNTIME_DIR, XDG_RUNTIME_DIR/dsh-emacs,
 * then the per-user directory under the OS temporary directory.
 */
export function resolveRuntimeDir(config = {}, env = process.env, scratchDir = tmpdir()) {
  if (nonEmptyString(config?.runtimeDir)) return resolve(config.runtimeDir)
  if (nonEmptyString(env?.DSH_EMACS_RUNTIME_DIR)) return resolve(env.DSH_EMACS_RUNTIME_DIR)
  if (nonEmptyString(env?.XDG_RUNTIME_DIR)) return join(resolve(env.XDG_RUNTIME_DIR), 'dsh-emacs')
  const uid = hasUid() ? process.getuid() : 'unknown'
  return join(scratchDir, `dsh-emacs-${uid}`)
}

/**
 * Create and verify the runtime directory: real directory, owned by the current
 * user, and tightened to `0700`. Fail closed on symlinks, non-directories and
 * foreign ownership.
 */
export function ensureRuntimeDir(dir, options = {}) {
  const uid = Object.hasOwn(options, 'uid') ? options.uid : (hasUid() ? process.getuid() : undefined)
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 })
  } catch (error) {
    // A symlink (including a dangling one) or other existing path can make mkdir
    // fail; let lstat below either identify it or rethrow the original error.
    try {
      lstatSync(dir)
    } catch {
      throw error
    }
  }
  let stat = lstatSync(dir)
  if (stat.isSymbolicLink()) throw new Error(`runtime directory is a symlink: ${dir}`)
  if (!stat.isDirectory()) throw new Error(`runtime path is not a directory: ${dir}`)
  if (uid !== undefined && stat.uid !== uid) {
    throw new Error(`runtime directory is owned by uid ${stat.uid}, expected ${uid}: ${dir}`)
  }
  if ((stat.mode & 0o777) !== 0o700) {
    chmodSync(dir, 0o700)
    stat = lstatSync(dir)
    if (stat.isSymbolicLink()) throw new Error(`runtime directory is a symlink: ${dir}`)
    if (!stat.isDirectory()) throw new Error(`runtime path is not a directory: ${dir}`)
    if (uid !== undefined && stat.uid !== uid) {
      throw new Error(`runtime directory is owned by uid ${stat.uid}, expected ${uid}: ${dir}`)
    }
    if ((stat.mode & 0o777) !== 0o700) {
      throw new Error(`runtime directory permissions are not 0700: ${dir}`)
    }
  }
  return dir
}

/** Collision-resistant instance key `<tuiPid || dshPid>-<randomHex6>`. */
export function createInstanceKey(tuiPid, dshPid, randomHex) {
  const leader = positivePid(tuiPid) ? tuiPid : (positivePid(dshPid) ? dshPid : process.pid)
  const hex = typeof randomHex === 'string' && /^[0-9a-f]{6}$/i.test(randomHex)
    ? randomHex.toLowerCase()
    : randomBytes(3).toString('hex')
  return `${leader}-${hex}`
}

export function instancePaths(dir, key) {
  return {
    socketPath: join(dir, `${key}.sock`),
    metaPath: join(dir, `${key}.json`),
  }
}

/** Build the sidecar metadata object, omitting `tty` when the client has none. */
export function buildMetadata({ socketPath, clientInfo = {}, dshPid = process.pid, cwd, startedAt = new Date().toISOString() }) {
  const pid = positivePid(clientInfo?.pid) ? clientInfo.pid : dshPid
  const profile = nonEmptyString(clientInfo?.profile) ? clientInfo.profile : undefined
  const tty = nonEmptyString(clientInfo?.tty) ? clientInfo.tty : undefined
  return {
    version: METADATA_VERSION,
    socket: socketPath,
    pid,
    dshPid,
    ...(profile === undefined ? {} : { profile }),
    cwd,
    ...(tty === undefined ? {} : { tty }),
    startedAt,
  }
}

/** Canonicalize a working directory without ever throwing into startup. */
export function canonicalCwd(candidate) {
  const value = nonEmptyString(candidate) ? candidate : process.cwd()
  try {
    return realpathSync(value)
  } catch {
    return value
  }
}

/** Resolve the canonical working directory from ctx.workingDirectory or process.cwd(). */
export function cwdFromContext(ctx) {
  let candidate
  try {
    const service = typeof ctx?.get === 'function' ? ctx.get('workingDirectory') : undefined
    const workingDirectory = service ?? ctx?.workingDirectory
    if (nonEmptyString(workingDirectory)) {
      candidate = workingDirectory
    } else if (workingDirectory !== null && typeof workingDirectory === 'object') {
      if (nonEmptyString(workingDirectory.defaultDirectory)) candidate = workingDirectory.defaultDirectory
      else if (nonEmptyString(workingDirectory.cwd)) candidate = workingDirectory.cwd
      else if (typeof workingDirectory.get === 'function') {
        try {
          const value = workingDirectory.get()
          if (nonEmptyString(value)) candidate = value
        } catch {
          /* fall back to process.cwd() */
        }
      }
    }
  } catch {
    /* fall back to process.cwd() */
  }
  return canonicalCwd(candidate)
}

/** Write the metadata sidecar atomically with mode `0600` + rename. */
export function writeMetadataAtomic(metaPath, metadata) {
  const dir = dirname(metaPath)
  const tempPath = join(dir, `.${basename(metaPath)}.${process.pid}.${randomBytes(3).toString('hex')}.tmp`)
  try {
    writeFileSync(tempPath, `${JSON.stringify(metadata)}\n`, { encoding: 'utf8', mode: 0o600, flag: 'wx' })
    chmodSync(tempPath, 0o600)
    renameSync(tempPath, metaPath)
  } catch (error) {
    try {
      unlinkSync(tempPath)
    } catch {
      /* temp path may not exist, or rename already consumed it */
    }
    throw error
  }
  return metaPath
}

/** Default liveness probe: ESRCH means dead; EPERM/other errors keep the process. */
export function pidAlive(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error?.code !== 'ESRCH'
  }
}

/** Remove one instance's socket and metadata, ignoring missing files. */
export function removeInstanceFiles(socketPath, metaPath) {
  const removed = []
  for (const path of [metaPath, socketPath]) {
    if (!nonEmptyString(path)) continue
    try {
      unlinkSync(path)
      removed.push(path)
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error
    }
  }
  return removed
}

/**
 * Prune sidecars whose owning DSH process is gone. Valid metadata files use
 * `dshPid` (or `pid` when `dshPid` is absent); live or EPERM (foreign) PIDs are
 * preserved, and only a socket inside the runtime directory is ever unlinked.
 */
export function pruneStaleInstances(dir, options = {}) {
  const isAlive = typeof options.isAlive === 'function' ? options.isAlive : pidAlive
  let names
  try {
    names = readdirSync(dir)
  } catch {
    return []
  }
  const removed = []
  const resolvedDir = resolve(dir)
  for (const name of names) {
    if (!name.endsWith('.json')) continue
    const metaPath = join(dir, name)
    let metadata
    try {
      metadata = JSON.parse(readFileSync(metaPath, 'utf8'))
    } catch {
      continue
    }
    if (metadata === null || typeof metadata !== 'object' || Array.isArray(metadata)) continue
    const ownerPid = positivePid(metadata.dshPid)
      ? metadata.dshPid
      : (positivePid(metadata.pid) ? metadata.pid : undefined)
    if (ownerPid === undefined || isAlive(ownerPid)) continue

    let socketPath = metaPath.replace(/\.json$/, '.sock')
    if (nonEmptyString(metadata.socket)) {
      const candidate = resolve(metadata.socket)
      if (dirname(candidate) === resolvedDir && candidate.endsWith('.sock')) socketPath = candidate
    }
    try {
      if (removeInstanceFiles(socketPath, metaPath).length > 0) {
        removed.push({ metaPath, socketPath })
      }
    } catch {
      /* fail closed: a later start can retry pruning, never crash the bridge */
    }
  }
  return removed
}
