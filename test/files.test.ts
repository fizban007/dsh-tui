import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  activeMention, clearWorkspaceFileCache, fuzzySubsequenceScore, listWorkspaceFiles, rankFileCandidates,
  type FileCandidate,
} from '../src/core/files.js'

const paths = (candidates: readonly FileCandidate[]): string[] => candidates.map(candidate => candidate.path)

describe('activeMention (the @ token under the cursor)', () => {
  it('finds a mention that ends at the cursor', () => {
    expect(activeMention('@', 1)).toEqual({ start: 0, end: 1, query: '' })
    expect(activeMention('@src', 4)).toEqual({ start: 0, end: 4, query: 'src' })
    expect(activeMention('look at @src/app.ts', 19)).toEqual({ start: 8, end: 19, query: 'src/app.ts' })
    // the cursor may sit inside the line: only the text before it is the query
    expect(activeMention('look at @src/app.ts now', 12)).toEqual({ start: 8, end: 12, query: 'src' })
    // a mention after a newline is a fresh token
    expect(activeMention('one\n@two', 8)).toEqual({ start: 4, end: 8, query: 'two' })
  })

  it('ignores an @ that does not open a token, and any token with a space in it', () => {
    // an email is not a mention
    expect(activeMention('mail@example.com', 16)).toBeUndefined()
    expect(activeMention('a@b', 3)).toBeUndefined()
    // the token already ended at the space
    expect(activeMention('@src/app.ts ', 12)).toBeUndefined()
    expect(activeMention('say @one two', 12)).toBeUndefined()
    // no @ at all, or the cursor before the @
    expect(activeMention('plain text', 10)).toBeUndefined()
    expect(activeMention('@src', 0)).toBeUndefined()
    // out-of-range cursors are clamped rather than throwing
    expect(activeMention('@src', 99)).toEqual({ start: 0, end: 4, query: 'src' })
    expect(activeMention('@src', -3)).toBeUndefined()
  })

  it('parses the @! hidden-search trigger without leaking it into the query', () => {
    expect(activeMention('@!src', 5)).toEqual({ start: 0, end: 5, query: 'src', includeHidden: true })
    expect(activeMention('@!', 2)).toEqual({ start: 0, end: 2, query: '', includeHidden: true })
    expect(activeMention('look at @!ci', 12)).toEqual({
      start: 8, end: 12, query: 'ci', includeHidden: true,
    })
    // Plain mentions omit the flag and keep their exact previous shape.
    expect(activeMention('@src', 4)).toEqual({ start: 0, end: 4, query: 'src' })
  })

  it('keeps a line range while editing before the colon and closes completion once the cursor reaches it', () => {
    expect(activeMention('@cli:10-50', 4)).toEqual({
      start: 0, end: 4, query: 'cli', lineSuffix: ':10-50',
    })
    expect(activeMention('@cli:10-50', 2)).toEqual({
      start: 0, end: 2, query: 'c', lineSuffix: ':10-50',
    })
    expect(activeMention('@src/cli.ts:10', 11)).toEqual({
      start: 0, end: 11, query: 'src/cli.ts', lineSuffix: ':10',
    })
    expect(activeMention('@src/cli.ts:10-', 11)).toEqual({
      start: 0, end: 11, query: 'src/cli.ts', lineSuffix: ':10-',
    })
    expect(activeMention('@!:10-5', 2)).toEqual({
      start: 0, end: 2, query: '', includeHidden: true, lineSuffix: ':10-5',
    })
    // At or after the colon, completion yields undefined so Enter submits cleanly.
    expect(activeMention('@cli:10-50', 5)).toBeUndefined()
    expect(activeMention('@cli:10-50', 10)).toBeUndefined()
    expect(activeMention('@src/cli.ts:10-50', 17)).toBeUndefined()
    expect(activeMention('@src/cli.ts:', 12)).toBeUndefined()
  })
})

describe('fuzzy subsequence scoring', () => {
  it('matches case-insensitively as a subsequence', () => {
    expect(fuzzySubsequenceScore('srcr', 'src/profiles/render.ts')).toBeGreaterThan(0)
    expect(fuzzySubsequenceScore('README', 'readme.md')).toBeGreaterThan(0)
    expect(fuzzySubsequenceScore('xyz', 'src/app.ts')).toBeUndefined()
    expect(fuzzySubsequenceScore('appz', 'appx.ts')).toBeUndefined()
    expect(fuzzySubsequenceScore('', 'anything')).toBe(0)
  })

  it('rewards prefixes, boundaries and consecutive characters, and penalises gaps', () => {
    const prefix = fuzzySubsequenceScore('render', 'render.ts') ?? 0
    const scattered = fuzzySubsequenceScore('render', 'r/e/n/d/e/r.ts') ?? 0
    expect(prefix).toBeGreaterThan(scattered)
    // the same letter right after a `/` beats one buried inside a word
    const boundary = fuzzySubsequenceScore('r', 'x/render') ?? 0
    const middle = fuzzySubsequenceScore('r', 'xrxxxx') ?? 0
    expect(boundary).toBeGreaterThan(middle)
  })
})

describe('rankFileCandidates', () => {
  const candidates: FileCandidate[] = [
    { path: 'src/profiles/flare/render.ts', name: 'render.ts', kind: 'file' },
    { path: 'src/ui/render.ts', name: 'render.ts', kind: 'file' },
    { path: 'src/ui', name: 'ui', kind: 'directory' },
    { path: 'README.md', name: 'README.md', kind: 'file' },
    { path: 'docs/render-guide.md', name: 'render-guide.md', kind: 'file' },
  ]

  it('lists directories first on an empty query, shortest first', () => {
    expect(paths(rankFileCandidates(candidates, ''))).toEqual([
      'src/ui',
      'README.md',
      'src/ui/render.ts',
      'docs/render-guide.md',
      'src/profiles/flare/render.ts',
    ])
  })

  it('ranks the best fuzzy match first and caps the list at topK', () => {
    const ranked = paths(rankFileCandidates(candidates, 'render'))
    expect(ranked[0]).toBe('docs/render-guide.md')
    expect(ranked).not.toContain('README.md')
    expect(ranked).not.toContain('src/ui')
    expect(rankFileCandidates(candidates, 'render', 2)).toHaveLength(2)
    // a query with no match at all yields nothing
    expect(rankFileCandidates(candidates, 'zzzzzz')).toEqual([])
    // a basename-only match still counts when the query has no path separator
    expect(paths(rankFileCandidates(candidates, 'guide'))).toContain('docs/render-guide.md')
  })
})

describe('listWorkspaceFiles (bounded, cached workspace scan)', () => {
  afterEach(() => { clearWorkspaceFileCache() })

  function workspace(): string {
    const root = mkdtempSync(join(tmpdir(), 'dsh-tui-files-'))
    mkdirSync(join(root, 'src', 'core'), { recursive: true })
    mkdirSync(join(root, '.git'), { recursive: true })
    mkdirSync(join(root, 'node_modules', 'left-pad'), { recursive: true })
    mkdirSync(join(root, 'dist'), { recursive: true })
    mkdirSync(join(root, '.next'), { recursive: true })
    mkdirSync(join(root, '__pycache__'), { recursive: true })
    mkdirSync(join(root, '.github', 'workflows'), { recursive: true })
    mkdirSync(join(root, '.agents', 'skills'), { recursive: true })
    writeFileSync(join(root, 'README.md'), '# test\n')
    writeFileSync(join(root, 'src', 'app.ts'), 'export {}\n')
    writeFileSync(join(root, 'src', 'core', 'files.ts'), 'export {}\n')
    writeFileSync(join(root, '.env.example'), 'KEY=value\n')
    writeFileSync(join(root, '.gitignore'), 'dist\n')
    writeFileSync(join(root, '.github', 'workflows', 'ci.yml'), 'name: ci\n')
    writeFileSync(join(root, '.agents', 'skills', 'review.md'), '# review\n')
    writeFileSync(join(root, '.git', 'config'), '[core]\n')
    writeFileSync(join(root, 'node_modules', 'left-pad', 'index.js'), 'module.exports = {}\n')
    writeFileSync(join(root, 'dist', 'out.js'), 'console.log(1)\n')
    writeFileSync(join(root, '.next', 'cache.json'), '{}\n')
    writeFileSync(join(root, '__pycache__', 'x.pyc'), '')
    return root
  }

  it('walks files and directories while skipping .git, node_modules and build output', () => {
    const root = workspace()
    const found = listWorkspaceFiles(root)
    const listed = paths(found)
    expect(listed).toContain('README.md')
    expect(listed).toContain('src')
    expect(listed).toContain('src/app.ts')
    expect(listed).toContain('src/core')
    expect(listed).toContain('src/core/files.ts')
    expect(listed.some(path => path.startsWith('.git'))).toBe(false)
    expect(listed.some(path => path.startsWith('node_modules'))).toBe(false)
    expect(listed.some(path => path.startsWith('dist'))).toBe(false)
    expect(listed.some(path => path.startsWith('.next'))).toBe(false)
    expect(listed.some(path => path.startsWith('__pycache__'))).toBe(false)
    expect(listed.some(path => path.startsWith('.'))).toBe(false)
    // every entry carries its basename and kind
    expect(found.find(entry => entry.path === 'src')?.kind).toBe('directory')
    expect(found.find(entry => entry.path === 'src/app.ts')).toEqual({ path: 'src/app.ts', name: 'app.ts', kind: 'file' })
  })

  it('lists hidden dotfiles and dot-directories only when includeHidden is requested', () => {
    const root = workspace()
    const listed = paths(listWorkspaceFiles(root, { includeHidden: true }))
    expect(listed).toContain('.github')
    expect(listed).toContain('.github/workflows')
    expect(listed).toContain('.github/workflows/ci.yml')
    expect(listed).toContain('.agents/skills/review.md')
    expect(listed).toContain('.env.example')
    expect(listed).toContain('.gitignore')
    expect(listed).toContain('src/app.ts')
    // Hidden mode still skips .git, node_modules and build/cache directories.
    expect(listed.some(path => path.toLowerCase() === '.git' || path.toLowerCase().startsWith('.git/'))).toBe(false)
    expect(listed.some(path => path.startsWith('node_modules'))).toBe(false)
    expect(listed.some(path => path.startsWith('dist'))).toBe(false)
    expect(listed.some(path => path.startsWith('.next'))).toBe(false)
    expect(listed.some(path => path.startsWith('__pycache__'))).toBe(false)
  })

  it('caches hidden and normal listings separately', () => {
    const root = workspace()
    const normal = listWorkspaceFiles(root)
    const hidden = listWorkspaceFiles(root, { includeHidden: true })
    expect(paths(normal)).not.toContain('.env.example')
    expect(paths(normal)).not.toContain('.github/workflows/ci.yml')
    expect(paths(hidden)).toContain('.env.example')
    expect(paths(hidden)).toContain('.github/workflows/ci.yml')
    expect(listWorkspaceFiles(root)).toBe(normal)
    expect(listWorkspaceFiles(root, { includeHidden: false })).toBe(normal)
    expect(listWorkspaceFiles(root, { includeHidden: true })).toBe(hidden)
    expect(listWorkspaceFiles(root, { includeHidden: true })).not.toBe(normal)
    expect(paths(normal).some(path => path.startsWith('.'))).toBe(false)
  })

  it('reuses the cached scan and respects the entry and depth bounds', () => {
    const root = workspace()
    const first = listWorkspaceFiles(root)
    expect(listWorkspaceFiles(root)).toBe(first)
    clearWorkspaceFileCache()
    expect(listWorkspaceFiles(root)).not.toBe(first)

    // a tiny budget stops the walk early
    const small = listWorkspaceFiles(root, { maxEntries: 3 })
    expect(small.length).toBeLessThanOrEqual(3)
    // depth 0 lists the top level only
    const shallow = listWorkspaceFiles(root, { maxDepth: 0 })
    expect(paths(shallow)).toContain('src')
    expect(paths(shallow)).not.toContain('src/app.ts')
    // a directory that does not exist yields no files instead of throwing
    expect(listWorkspaceFiles(join(root, 'nope'))).toEqual([])
  })

  it('skips .git regular files from linked worktrees and submodules', () => {
    const root = mkdtempSync(join(tmpdir(), 'dsh-tui-files-worktree-'))
    try {
      // A linked worktree's `.git` is a regular file, not a directory; a root `.git` file
      // and an uppercase alias must be skipped before the directory/file split too.
      writeFileSync(join(root, '.git'), 'gitdir: /tmp/main/.git/worktrees/root\n')
      mkdirSync(join(root, 'wt-c'))
      writeFileSync(join(root, 'wt-c', '.git'), 'gitdir: /tmp/main/.git/worktrees/wt-c\n')
      writeFileSync(join(root, 'wt-c', '.GIT'), 'gitdir: /tmp/main/.git/worktrees/upper\n')
      writeFileSync(join(root, 'wt-c', 'app.ts'), 'export {}\n')
      const listed = paths(listWorkspaceFiles(root))
      expect(listed).toContain('wt-c')
      expect(listed).toContain('wt-c/app.ts')
      expect(listed).not.toContain('.git')
      expect(listed).not.toContain('wt-c/.git')
      expect(listed).not.toContain('wt-c/.GIT')
      expect(listed.some(path => path.toLowerCase().endsWith('/.git'))).toBe(false)
      const hidden = paths(listWorkspaceFiles(root, { includeHidden: true }))
      expect(hidden).toContain('wt-c/app.ts')
      expect(hidden).not.toContain('.git')
      expect(hidden).not.toContain('wt-c/.git')
      expect(hidden).not.toContain('wt-c/.GIT')
      expect(hidden.some(path => path.toLowerCase() === '.git' || path.toLowerCase().endsWith('/.git'))).toBe(false)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})
