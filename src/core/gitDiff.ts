/**
 * Read-only view of the uncommitted working tree: the repository root, the current
 * branch, staged and unstaged unified diffs, and the untracked files — everything the
 * `/diff` overlay shows.
 *
 * The module is defensive in three directions. Every `git` call runs through the shared
 * neutraliser (`src/state/checkpoints.ts`): the environment drops inherited repository
 * pointers, `GIT_CONFIG*` and `GIT_EXTERNAL_DIFF`, sets `GIT_NO_LAZY_FETCH=1`,
 * `GIT_NO_REPLACE_OBJECTS=1` and `GIT_TERMINAL_PROMPT=0`, and applies the fixed
 * `BASE_NEUTRAL_CONFIG` overrides (`core.fsmonitor=false`, `diff.external=`,
 * `core.pager=cat`, `core.hooksPath=/dev/null`, `core.sparseCheckout=false`) through
 * `GIT_CONFIG_COUNT` — and the diff calls add `--no-ext-diff`, `--no-textconv`,
 * `--ignore-submodules=dirty` and `--submodule=short` on top, so a repository cannot run an
 * external diff driver, textconv, fsmonitor, pager, or hook through `.git/config` or
 * `.gitattributes`, and a moved `160000` gitlink never descends into the nested repo even
 * when local `diff.submodule = diff` is configured. A narrow repo-local filter guard (shared
 * with snapshots/restores) rejects `local`/`worktree`-scope `filter.*` commands — including
 * `include.path` entries — outside `filter.<name>.required` and exact stock `git-lfs`
 * clean/smudge/filter-process commands (including the `--skip-smudge` variants), rejects
 * `lfs.extension.*`/`lfs.customtransfer.*`/
 * `*.standalonetransferagent`, and recursively inspects checked-out `160000` gitlinks for
 * the same keys, while trusted `global`/`system` `git lfs` config is allowed. The diff calls
 * pass `--ignore-submodules=dirty` and `--submodule=short` so a moved submodule commit is
 * still shown in the short `-Subproject commit`/`+Subproject commit` form without invoking
 * nested working-tree filters or descending into the nested repository.
 * Output is bounded: each diff stream is capped at 512 KiB and the command time at 10
 * seconds, so a huge or wedged repository cannot freeze the TUI. And nothing throws: a
 * missing `git`, a directory that is not a repository, or a failing command all come
 * back as a `WorkingTreeDiff` result.
 *
 * Zero UI or profile imports — this is a plain node module.
 */
import { execFile } from 'node:child_process'
import { checkRepoLocalGitFilters, cleanGitEnv, neutralGitEnv, withGitCeilingForCwd } from '../state/checkpoints.js'

/** Cap on one unified-diff stream (512 KiB), so a giant change cannot flood memory. */
export const GIT_DIFF_MAX_BYTES = 512 * 1024
/** How many untracked paths are listed before the rest are dropped. */
export const UNTRACKED_MAX_FILES = 200
/** How long one `git` invocation may run before it is abandoned. */
const GIT_TIMEOUT_MS = 10_000
/** Cap for `git ls-files` output: a path listing is tiny next to a diff, but still bounded. */
const GIT_LISTING_MAX_BYTES = 4 * 1024 * 1024
/** Cap for small rev-parse answers. */
const GIT_SMALL_MAX_BYTES = 64 * 1024

/**
 * Flags every invocation carries: no fsmonitor hook, no external diff driver, no pager and
 * no repository hooks, so repository configuration can never spawn a command for a `/diff`
 * read. (`--no-ext-diff` is what actually disables an external driver; `-c diff.external=`
 * clears the configured value as well, `core.pager=cat` keeps output plain, and
 * `core.hooksPath=/dev/null` points hook lookup at a file so no hook — e.g.
 * `post-index-change`, which `git diff` itself runs when it refreshes and rewrites the
 * index — can execute.)
 */
const SAFE_GIT_FLAGS = [
  '-c', 'core.fsmonitor=false',
  '-c', 'diff.external=',
  '-c', 'core.pager=cat',
  '-c', 'core.hooksPath=/dev/null',
]

/** One changed file in the working tree, as the summary block lists it. */
export interface DiffFileSummary {
  path: string
  added: number
  removed: number
  /** Has staged changes (`git diff --cached`). */
  staged: boolean
  /** Has unstaged changes (`git diff`). */
  unstaged: boolean
  /** Present only in the untracked list. */
  untracked?: boolean
}

/** A successful working-tree read: everything `/diff` needs, already bounded. */
export interface WorkingTreeDiffOk {
  ok: true
  repoRoot: string
  branch: string
  files: DiffFileSummary[]
  stagedDiff: string
  unstagedDiff: string
  untrackedFiles: string[]
  /** True when a diff stream hit {@link GIT_DIFF_MAX_BYTES} and was cut short. */
  truncated: boolean
}

/** A read that could not produce a diff: no repository, no git, or a failed command. */
export interface WorkingTreeDiffError {
  ok: false
  /** True when the directory simply is not inside a git work tree. */
  notRepo?: boolean
  error: string
}

export type WorkingTreeDiff = WorkingTreeDiffOk | WorkingTreeDiffError

/** Per-file line counts extracted from a unified diff. */
export interface DiffFileCounts {
  path: string
  added: number
  removed: number
}

/**
 * Decode one git-quoted path (`"a/caf\303\251.txt"`). Unquoted paths are returned as
 * given; a quoted one is unescaped C-style, with octal escapes read back as UTF-8 bytes.
 */
function unquoteGitPath(raw: string): string {
  const text = raw.trim()
  if (!text.startsWith('"') || !text.endsWith('"') || text.length < 2) return text
  const body = text.slice(1, -1)
  const bytes: number[] = []
  const simple: Record<string, number> = { n: 10, t: 9, r: 13, a: 7, b: 8, f: 12, v: 11, '"': 34, '\\': 92 }
  for (let index = 0; index < body.length; index += 1) {
    const ch = body[index] ?? ''
    if (ch !== '\\') {
      for (const byte of Buffer.from(ch, 'utf8')) bytes.push(byte)
      continue
    }
    index += 1
    const next = body[index]
    if (next === undefined) break
    if (next >= '0' && next <= '7') {
      let octal = next
      for (let more = 0; more < 2; more += 1) {
        const digit = body[index + 1]
        if (digit !== undefined && digit >= '0' && digit <= '7') {
          octal += digit
          index += 1
        } else {
          break
        }
      }
      bytes.push(Number.parseInt(octal, 8) & 0xff)
      continue
    }
    const mapped = simple[next]
    if (mapped !== undefined) bytes.push(mapped)
    else for (const byte of Buffer.from(next, 'utf8')) bytes.push(byte)
  }
  return Buffer.from(bytes).toString('utf8')
}

/** The path of the `b` side of a `diff --git` line (dropping the `b/` prefix). */
function diffGitBPath(rest: string): string {
  let bSide = ''
  if (rest.startsWith('"')) {
    // A quoted a-side: skip to its closing quote, then the b-side is what follows.
    let index = 1
    while (index < rest.length) {
      const ch = rest[index]
      if (ch === '\\') {
        index += 2
        continue
      }
      if (ch === '"') break
      index += 1
    }
    bSide = rest.slice(index + 1).trimStart()
  } else {
    const quotedAt = rest.indexOf(' "b/')
    const plainAt = rest.lastIndexOf(' b/')
    if (quotedAt >= 0 && quotedAt > plainAt) bSide = rest.slice(quotedAt + 1)
    else if (plainAt >= 0) bSide = rest.slice(plainAt + 1)
  }
  const path = unquoteGitPath(bSide)
  return path.startsWith('b/') ? path.slice(2) : path
}

/** Strip the `a/` or `b/` prefix git puts on `---`/`+++` paths. */
function stripSidePrefix(raw: string, prefix: 'a/' | 'b/'): string {
  const path = unquoteGitPath(raw)
  return path.startsWith(prefix) ? path.slice(prefix.length) : path
}

/**
 * Per-file line counts of a unified diff: paths from `diff --git`/`+++`/`---` headers and
 * the `+`/`-` lines counted inside the file's hunks.
 *
 * Header lines are only trusted outside a hunk: a content line that starts with `++`
 * appears in the diff as `+++` and must count as an added line, not a file header.
 */
export function summarizeUnifiedDiff(diff: string): DiffFileCounts[] {
  const out: DiffFileCounts[] = []
  if (diff.length === 0) return out
  let current: DiffFileCounts | undefined
  let inHunk = false
  const flush = (): void => {
    if (current !== undefined && current.path.length > 0) out.push(current)
    current = undefined
  }
  for (const line of diff.split('\n')) {
    if (line.startsWith('diff --git ')) {
      flush()
      inHunk = false
      current = { path: diffGitBPath(line.slice('diff --git '.length)), added: 0, removed: 0 }
      continue
    }
    if (current === undefined) continue
    if (!inHunk && line.startsWith('+++ ')) {
      const value = line.slice(4).trim()
      if (value.length > 0 && value !== '/dev/null') current.path = stripSidePrefix(value, 'b/')
      continue
    }
    if (!inHunk && line.startsWith('--- ')) {
      const value = line.slice(4).trim()
      // A new file has no a-side (`--- /dev/null`): its path comes from `+++` or the header.
      if (value.length > 0 && value !== '/dev/null' && current.path.length === 0) {
        current.path = stripSidePrefix(value, 'a/')
      }
      continue
    }
    if (line.startsWith('@@')) {
      inHunk = true
      continue
    }
    if (line.startsWith('+')) current.added += 1
    else if (line.startsWith('-')) current.removed += 1
  }
  flush()
  return out
}

interface GitRun {
  ok: boolean
  stdout: string
  stderr: string
  /** The output hit the byte cap: it is partial, not a failure. */
  overflow?: boolean
}

function runGit(cwd: string, args: string[], maxBytes: number, env: NodeJS.ProcessEnv): Promise<GitRun> {
  return new Promise((resolve) => {
    try {
      execFile('git', ['-C', cwd, ...SAFE_GIT_FLAGS, ...args], {
        cwd,
        env,
        timeout: GIT_TIMEOUT_MS,
        maxBuffer: maxBytes,
      }, (error, stdout, stderr) => {
        const out = String(stdout ?? '')
        const err = String(stderr ?? '')
        if (error === null) {
          resolve({ ok: true, stdout: out, stderr: err })
          return
        }
        const code = (error as { code?: unknown }).code
        if (code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') {
          // Not a git failure: the output did not fit. The partial text is usable.
          resolve({ ok: true, stdout: out, stderr: err, overflow: true })
          return
        }
        const killed = (error as { killed?: boolean; signal?: unknown }).killed === true
        if (code === 'ETIMEDOUT' || killed) {
          resolve({ ok: false, stdout: out, stderr: 'git timed out', overflow: false })
          return
        }
        resolve({ ok: false, stdout: out, stderr: err.trim().length > 0 ? err : error.message })
      })
    } catch (error) {
      resolve({ ok: false, stdout: '', stderr: error instanceof Error ? error.message : String(error) })
    }
  })
}

/** The current branch: its name, else the detached short SHA, else `(unborn)`. */
async function readBranch(repoRoot: string, env: NodeJS.ProcessEnv): Promise<string> {
  const name = await runGit(repoRoot, ['rev-parse', '--abbrev-ref', 'HEAD'], GIT_SMALL_MAX_BYTES, env)
  const trimmed = name.ok ? name.stdout.trim() : ''
  // A detached HEAD answers literally `HEAD`, and an unborn branch fails outright:
  // neither names a branch, so fall through to the commit-sha answer.
  if (trimmed.length > 0 && trimmed !== 'HEAD') return trimmed
  const sha = await runGit(repoRoot, ['rev-parse', '--short', 'HEAD'], GIT_SMALL_MAX_BYTES, env)
  const short = sha.ok ? sha.stdout.trim() : ''
  return short.length > 0 ? short : '(unborn)'
}

function firstLine(text: string): string {
  return text.trim().split('\n')[0] ?? ''
}

/**
 * Read the working tree's uncommitted changes for `cwd`: the repository root, branch,
 * staged and unstaged diffs (each capped at {@link GIT_DIFF_MAX_BYTES}), and the
 * untracked files (capped at {@link UNTRACKED_MAX_FILES}). Never throws: failures come
 * back as `{ ok: false, error }`, and a directory outside a work tree as
 * `{ ok: false, notRepo: true }`.
 */
export async function readWorkingTreeDiff(cwd: string): Promise<WorkingTreeDiff> {
  // One neutralised environment for the whole read: inherited repository pointers and
  // command-scope config are scrubbed, and the fixed `BASE_NEUTRAL_CONFIG` overrides
  // (`core.fsmonitor=false`, `diff.external=`, `core.pager=cat`,
  // `core.hooksPath=/dev/null`, `core.sparseCheckout=false`) are carried through
  // `GIT_CONFIG_COUNT`. The diff calls below add `--no-ext-diff --no-textconv
  // --ignore-submodules=dirty --submodule=short`, so neither `.git/config` external drivers
  // nor `.gitattributes` textconv commands run and a moved gitlink never descends into the
  // nested repo.
  const env = withGitCeilingForCwd(cwd, await neutralGitEnv(cwd, cleanGitEnv(), { timeoutMs: GIT_TIMEOUT_MS }))
  const root = await runGit(cwd, ['rev-parse', '--show-toplevel'], GIT_SMALL_MAX_BYTES, env)
  if (!root.ok) {
    if (/not a git repository/i.test(root.stderr)) {
      return { ok: false, notRepo: true, error: 'Not a git repository' }
    }
    return { ok: false, error: firstLine(root.stderr) || 'git rev-parse failed' }
  }
  const repoRoot = root.stdout.trim()
  if (repoRoot.length === 0) {
    // A directory that is not inside a work tree (e.g. the `.git` directory itself).
    return { ok: false, notRepo: true, error: 'Not a git repository' }
  }

  // A repo-local custom `filter.*`/LFS command (including one pulled in through
  // `include.path`, or in a checked-out nested submodule) can run outside the sandbox on a
  // diff read; stock git-lfs commands, benign `lfs.*` settings, and global/system-scope
  // configuration stay trusted.
  const filters = await checkRepoLocalGitFilters(repoRoot, process.env)
  if (!filters.ok) return { ok: false, error: filters.error ?? 'untrusted repo-local git filter' }

  const branch = await readBranch(repoRoot, env)

  // `--no-ext-diff` disables an external diff driver from `.git/config` or
  // `GIT_EXTERNAL_DIFF` (`diff.external=` in `BASE_NEUTRAL_CONFIG` also clears the
  // configured value), `--no-textconv` stops a `.gitattributes` `diff=<driver>` textconv
  // command from running, `--ignore-submodules=dirty` still reports moved submodule commit
  // SHAs without recursing into nested working-tree filters, and `--submodule=short` forces
  // the short `-Subproject commit`/`+Subproject commit` format instead of honouring a local
  // `diff.submodule = diff`, whose nested `git diff` would not carry `--no-ext-diff` /
  // `--no-textconv` and could run a nested `diff.<name>.command`.
  const staged = await runGit(repoRoot, ['diff', '--cached', '--no-ext-diff', '--no-textconv', '--ignore-submodules=dirty', '--submodule=short', '--no-color', '--unified=3'], GIT_DIFF_MAX_BYTES, env)
  if (!staged.ok) return { ok: false, error: firstLine(staged.stderr) || 'git diff --cached failed' }
  const unstaged = await runGit(repoRoot, ['diff', '--no-ext-diff', '--no-textconv', '--ignore-submodules=dirty', '--submodule=short', '--no-color', '--unified=3'], GIT_DIFF_MAX_BYTES, env)
  if (!unstaged.ok) return { ok: false, error: firstLine(unstaged.stderr) || 'git diff failed' }
  const others = await runGit(repoRoot, ['ls-files', '--others', '--exclude-standard'], GIT_LISTING_MAX_BYTES, env)
  if (!others.ok) return { ok: false, error: firstLine(others.stderr) || 'git ls-files failed' }

  const stagedDiff = staged.stdout
  const unstagedDiff = unstaged.stdout
  const truncated = staged.overflow === true || unstaged.overflow === true
  const untrackedFiles = others.stdout
    .split('\n')
    .map(line => unquoteGitPath(line))
    .filter(path => path.length > 0)
    .slice(0, UNTRACKED_MAX_FILES)

  // Merge the three sources by path: a file can be staged, unstaged and (never) untracked
  // at once, so its tags and counts are combined instead of overwritten.
  const byPath = new Map<string, DiffFileSummary>()
  const ensure = (path: string): DiffFileSummary => {
    const existing = byPath.get(path)
    if (existing !== undefined) return existing
    const created: DiffFileSummary = { path, added: 0, removed: 0, staged: false, unstaged: false }
    byPath.set(path, created)
    return created
  }
  for (const entry of summarizeUnifiedDiff(stagedDiff)) {
    const summary = ensure(entry.path)
    summary.staged = true
    summary.added += entry.added
    summary.removed += entry.removed
  }
  for (const entry of summarizeUnifiedDiff(unstagedDiff)) {
    const summary = ensure(entry.path)
    summary.unstaged = true
    summary.added += entry.added
    summary.removed += entry.removed
  }
  for (const path of untrackedFiles) {
    const summary = ensure(path)
    summary.untracked = true
  }
  const files = [...byPath.values()].sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0))

  return { ok: true, repoRoot, branch, files, stagedDiff, unstagedDiff, untrackedFiles, truncated }
}
