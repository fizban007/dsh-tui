/**
 * `@` file mentions for the prompt: the token under the cursor, the workspace's files and
 * a small fuzzy ranker. Everything here is pure and dependency-free; the scan is bounded
 * and cached, so typing `@...` never waits on the filesystem.
 */
import { readdirSync } from 'node:fs'
import { join } from 'node:path'

/** Directories that never hold a file worth mentioning: skipped whole. */
const SKIP_DIRECTORIES = new Set([
  '.git', 'node_modules', 'dist', 'target', '.next', 'build', '__pycache__',
  '.turbo', '.cache', 'coverage', '.venv', 'venv',
])

/** Entries a scan returns before it stops walking. */
const DEFAULT_MAX_ENTRIES = 2000
/** Directory levels a scan descends below the workspace root. */
const DEFAULT_MAX_DEPTH = 6
/** How long a scan of one workspace is reused before it is taken again. */
const CACHE_TTL_MS = 5000

export interface MentionToken {
  /** Offset of the `@`. */
  start: number
  /** Offset just past the query (the cursor). */
  end: number
  /** The text between `@` and the cursor; may be empty (`@` alone lists everything). */
  query: string
}

export interface FileCandidate {
  /** Path relative to the workspace root, `/`-separated. */
  path: string
  /** The last path segment. */
  name: string
  kind: 'file' | 'directory'
}

/**
 * The `@<query>` token the cursor sits at the end of, or `undefined` when the cursor is
 * not inside one. A mention starts at an `@` at offset 0 or right after whitespace, and
 * runs to the cursor without any whitespace in between — so `@src/app.ts` is one token
 * while `mail@example.com` is not.
 */
export function activeMention(input: string, cursor: number): MentionToken | undefined {
  const at = Math.max(0, Math.min(cursor, input.length))
  for (let index = at - 1; index >= 0; index -= 1) {
    const ch = input[index] ?? ''
    if (/\s/.test(ch)) return undefined
    if (ch !== '@') continue
    // The `@` has to open the token: start of the prompt, or after a space.
    if (index > 0 && !/\s/.test(input[index - 1] ?? '')) return undefined
    return { start: index, end: at, query: input.slice(index + 1, at) }
  }
  return undefined
}

/** Characters that begin a new segment of a path: matches there are worth more. */
const BOUNDARY = /[/\\\-_. ]/

/**
 * How well *query* matches *candidate* as a case-insensitive subsequence, or `undefined`
 * when it does not match at all. Higher is better: consecutive characters, matches at a
 * path boundary and a whole-string prefix all score up, while skipped characters cost.
 */
export function fuzzySubsequenceScore(query: string, candidate: string): number | undefined {
  const needle = query.toLowerCase()
  if (needle.length === 0) return 0
  const haystack = candidate.toLowerCase()
  let from = 0
  let previous = -2
  let first = -1
  let score = 0
  for (let index = 0; index < needle.length; index += 1) {
    const found = haystack.indexOf(needle[index] ?? '', from)
    if (found < 0) return undefined
    if (first < 0) first = found
    score += 10
    const gap = found - from
    if (gap > 0) score -= Math.min(gap * 2, 8)
    if (found === previous + 1) score += 5
    if (found === 0 || BOUNDARY.test(haystack[found - 1] ?? '')) score += 8
    from = found + 1
    previous = found
  }
  if (haystack.startsWith(needle)) score += 25
  // A match that starts inside the basename beats one scattered across parent folders.
  const slash = haystack.lastIndexOf('/')
  if (slash >= 0 && first > slash) score += 6
  return score
}

/**
 * The best `topK` candidates for *query*, best first. An empty query lists directories
 * then files, shortest path first; otherwise the fuzzy score decides and ties go to the
 * shorter path.
 */
export function rankFileCandidates(candidates: readonly FileCandidate[], query: string, topK = 50): FileCandidate[] {
  const limit = Math.max(0, topK)
  const needle = query.trim()
  if (needle.length === 0) {
    return [...candidates]
      .sort((left, right) => {
        if (left.kind !== right.kind) return left.kind === 'directory' ? -1 : 1
        return left.path.length - right.path.length || left.path.localeCompare(right.path)
      })
      .slice(0, limit)
  }
  const scored: Array<{ candidate: FileCandidate; score: number }> = []
  for (const candidate of candidates) {
    let score = fuzzySubsequenceScore(needle, candidate.path)
    // Without a path separator in the query, the basename alone is a fine match too.
    if (score === undefined && !needle.includes('/')) {
      const byName = fuzzySubsequenceScore(needle, candidate.name)
      if (byName !== undefined) score = byName + 4
    }
    if (score === undefined) continue
    scored.push({ candidate, score })
  }
  scored.sort((left, right) =>
    right.score - left.score
    || left.candidate.path.length - right.candidate.path.length
    || left.candidate.path.localeCompare(right.candidate.path))
  return scored.slice(0, limit).map(entry => entry.candidate)
}

interface CacheEntry {
  at: number
  files: FileCandidate[]
}

const cache = new Map<string, CacheEntry>()

/** Drop the cached scans (tests, or a workspace that changed under a long-lived TUI). */
export function clearWorkspaceFileCache(): void {
  cache.clear()
}

export interface ListWorkspaceFilesOptions {
  maxEntries?: number
  maxDepth?: number
}

/**
 * The workspace's files and directories for `@` completion: a bounded breadth-first walk
 * from *cwd* that skips `.git`, `node_modules`, build output and caches. The result is
 * cached per workspace for a few seconds, so a keystroke re-rank costs nothing; a
 * workspace that cannot be read yields `[]` rather than an error.
 */
export function listWorkspaceFiles(cwd: string, options: ListWorkspaceFilesOptions = {}): FileCandidate[] {
  const maxEntries = Math.max(1, Math.floor(options.maxEntries ?? DEFAULT_MAX_ENTRIES))
  const maxDepth = Math.max(0, Math.floor(options.maxDepth ?? DEFAULT_MAX_DEPTH))
  const key = `${cwd}\u0000${maxEntries}\u0000${maxDepth}`
  const now = Date.now()
  const cached = cache.get(key)
  if (cached !== undefined && now - cached.at < CACHE_TTL_MS) return cached.files

  const files: FileCandidate[] = []
  const queue: Array<{ dir: string; depth: number }> = [{ dir: '', depth: 0 }]
  let cursor = 0
  while (cursor < queue.length && files.length < maxEntries) {
    const current = queue[cursor++]
    if (current === undefined) break
    const absolute = current.dir.length === 0 ? cwd : join(cwd, current.dir)
    let entries: Array<{ name: string; isDirectory: () => boolean; isFile: () => boolean }>
    try {
      entries = readdirSync(absolute, { withFileTypes: true })
    } catch {
      continue
    }
    entries.sort((left, right) => left.name.localeCompare(right.name))
    for (const entry of entries) {
      if (files.length >= maxEntries) break
      // `.git` can be a regular file in a linked worktree or submodule (and an alias form
      // may be uppercase): skip it before the directory/file split so it never leaks into
      // `@` completions.
      if (entry.name.toLowerCase() === '.git') continue
      const path = current.dir.length === 0 ? entry.name : `${current.dir}/${entry.name}`
      if (entry.isDirectory()) {
        if (SKIP_DIRECTORIES.has(entry.name)) continue
        files.push({ path, name: entry.name, kind: 'directory' })
        if (current.depth < maxDepth) queue.push({ dir: path, depth: current.depth + 1 })
      } else if (entry.isFile()) {
        files.push({ path, name: entry.name, kind: 'file' })
      }
    }
  }
  cache.set(key, { at: now, files })
  return files
}
