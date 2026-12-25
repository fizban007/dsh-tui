import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

/**
 * Public-hygiene guard: no tracked file may carry a personal home-directory path, a
 * provider-internal address, a credential-looking token, or (in a manifest) an absolute
 * `link:`/`file:` path.
 *
 * Every pattern is structural — it describes a shape, never a private value — so this test
 * cannot leak what it is guarding against, and the patterns are the same ones
 * `scripts/pack-release.mjs` applies to the packaged tarball.
 */

const REPO_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)))

interface HygieneRule {
  /** Short, value-free name for the shape the rule matches. */
  name: string
  pattern: RegExp
  why: string
}

const CONTENT_RULES: readonly HygieneRule[] = [
  {
    name: 'machine-local home-directory path',
    // `/home/<user>/` or `/Users/<user>/`: placeholder accounts, CI users and literal docs
    // spellings are allowed, any other user segment is a personal path.
    pattern: /\/(?:home|Users)\/(?!x\b|user\b|someone\b|nobody\b|runner\b|ci\b|example\b)[a-z0-9._-]+\//i,
    why: 'embeds a machine-local home-directory path',
  },
  {
    name: 'provider-internal (CGNAT / overlay-mesh) address',
    pattern: /\b100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d{1,3}\.\d{1,3}\b/,
    why: 'embeds a provider-internal (CGNAT / overlay-mesh) IP address',
  },
  {
    name: 'overlay-mesh MagicDNS name',
    pattern: /\.ts\.net\b/,
    why: 'embeds an overlay-mesh MagicDNS name',
  },
  {
    name: 'GitHub access token',
    pattern: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/,
    why: 'embeds a GitHub access token',
  },
  {
    name: 'fine-grained GitHub token',
    pattern: /\bgithub_pat_[A-Za-z0-9_]{20,}\b/,
    why: 'embeds a fine-grained GitHub token',
  },
  {
    name: 'private key block',
    pattern: /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
    why: 'embeds a private key block',
  },
]

/** A manifest (`package.json` or `cordis*.yml`) must not point at an absolute local path. */
const ABSOLUTE_MANIFEST_PATH = /\b(?:link|file):\//i

/** No directories are excluded — every tracked text file in the repo is scanned. */
const EXCLUDED_PREFIXES: readonly string[] = []

/** Files whose fixtures are deliberate synthetic literals of a guarded shape. */
const SANCTIONED_FIXTURES: ReadonlySet<string> = new Set([
  // RFC 6598 address used as an mDNS discovery fixture.
  'plugins/flare/tests/discovery.test.mjs',
  // Credential-shaped fixtures for the redactor.
  'test/redact.test.ts',
])

/** Binary payloads carry no prose to leak. */
const BINARY_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.ico', '.tgz', '.gz', '.zip'])

function isBinary(file: string): boolean {
  const dot = file.lastIndexOf('.')
  return dot > file.lastIndexOf('/') && BINARY_EXTENSIONS.has(file.slice(dot).toLowerCase())
}

function isManifest(file: string): boolean {
  const base = file.split('/').pop() ?? ''
  return base === 'package.json' || /^cordis[^/]*\.ya?ml$/i.test(base)
}

/**
 * Directories the tree walk skips. A checkout exported without `.git` (a GitHub "Download
 * ZIP" or `git archive`) carries no ignore rules, so the walk has to know on its own which
 * directories hold installed dependencies, build output or git internals rather than
 * repository prose.
 */
const WALK_SKIP_DIRS: ReadonlySet<string> = new Set(['node_modules', 'dist', 'release', '.git'])

/** Whether `root` is inside a git work tree (`git ls-files` can answer for it). */
function insideWorkTree(root: string): boolean {
  try {
    const out = execFileSync('git', ['rev-parse', '--is-inside-work-tree'], {
      cwd: root,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    })
    return out.trim() === 'true'
  } catch {
    // Not a repository, or no `git` on the box: the walk below is the answer either way.
    return false
  }
}

/**
 * The tracked files of `root`, or `undefined` when the tree has no git index to ask
 * (a ZIP export or `git archive` checkout has none).
 */
function trackedFiles(root: string): string[] | undefined {
  if (!insideWorkTree(root)) return undefined
  const listing = execFileSync('git', ['ls-files', '-z'], {
    cwd: root,
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
  })
  return listing.split('\0').filter(name => name.length > 0)
}

/** Every file under `root`, as forward-slash relative paths, skipping {@link WALK_SKIP_DIRS}. */
function walkFiles(root: string, relDir = ''): string[] {
  const dir = relDir.length === 0 ? root : join(root, relDir)
  const out: string[] = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const rel = relDir.length === 0 ? entry.name : `${relDir}/${entry.name}`
    // A directory is descended into unless it is build/dependency/git output; a symlink is
    // neither (`isDirectory` is false for a link) and is skipped so a loop cannot recurse.
    if (entry.isDirectory()) {
      if (WALK_SKIP_DIRS.has(entry.name)) continue
      out.push(...walkFiles(root, rel))
      continue
    }
    if (entry.isFile()) out.push(rel)
  }
  return out
}

/** Every file of `root` the hygiene rules apply to, from git when available and a walk otherwise. */
function listScannedFiles(root: string): string[] {
  return (trackedFiles(root) ?? walkFiles(root))
    .filter(name => !EXCLUDED_PREFIXES.some(prefix => name.startsWith(prefix)))
    .filter(name => !SANCTIONED_FIXTURES.has(name))
    .filter(name => !isBinary(name))
    // An entry deleted in the working tree but not yet removed from the index has no
    // content to check: git reports it until the removal is staged.
    .filter(name => existsSync(join(root, name)))
    .sort()
}

function scannedFiles(): string[] {
  return listScannedFiles(REPO_ROOT)
}

/** Every hygiene violation in one text, as `line: rule — why` strings. */
function violationsIn(file: string, text: string): string[] {
  const found: string[] = []
  const manifest = isManifest(file)
  const lines = text.split('\n')
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? ''
    for (const rule of CONTENT_RULES) {
      if (rule.pattern.test(line)) found.push(`${file}:${index + 1} ${rule.why}: ${line.trim().slice(0, 120)}`)
    }
    if (manifest && ABSOLUTE_MANIFEST_PATH.test(line)) {
      found.push(`${file}:${index + 1} embeds an absolute link:/ or file:/ path: ${line.trim().slice(0, 120)}`)
    }
  }
  return found
}

describe('public hygiene (tracked files)', () => {
  it('carries no personal path, internal address, credential or absolute manifest path', () => {
    const files = scannedFiles()
    // The guard is only meaningful over a real tree: a broken `git ls-files` must not read
    // as "nothing to check".
    expect(files.length).toBeGreaterThan(50)
    const violations: string[] = []
    for (const file of files) {
      violations.push(...violationsIn(file, readFileSync(join(REPO_ROOT, file), 'utf8')))
    }
    expect(violations).toEqual([])
  })

  it('catches each guarded shape and ignores placeholder homes', () => {
    // Samples are built at run time so this file never carries a literal of a guarded shape
    // itself (it is tracked, so it is scanned by the test above).
    const samples: Array<[string, string]> = [
      ['machine-local home-directory path', ['', 'home', 'alice', 'project', 'src.ts'].join('/')],
      ['provider-internal (CGNAT / overlay-mesh) address', ['100', '96', '1', '2'].join('.')],
      ['overlay-mesh MagicDNS name', ['node1', 'tail', 'ts', 'net'].join('.')],
      ['GitHub access token', `ghp${'_'}${'a'.repeat(30)}`],
      ['fine-grained GitHub token', `github_pat${'_'}${'A'.repeat(30)}`],
      ['private key block', `-----BEGIN ${'RSA PRIVATE KEY-----'}`],
    ]
    for (const [name, sample] of samples) {
      const rule = CONTENT_RULES.find(entry => entry.name === name)
      expect(rule, `missing rule for ${name}`).toBeDefined()
      expect(rule?.pattern.test(sample), `${name} must match its sample`).toBe(true)
      expect(violationsIn('sample.txt', sample)).toHaveLength(1)
    }

    // Placeholder home directories are documentation-safe and must not match.
    for (const clean of [
      ['', 'home', 'user', 'src', 'app.ts'].join('/'),
      ['', 'home', 'nobody', 'x'].join('/'),
      '/home/x/work',
      '/Users/someone/repo',
      'https://example.com/alice/x',
    ]) {
      expect(CONTENT_RULES.some(rule => rule.pattern.test(clean)), clean).toBe(false)
    }
  })

  it('walks the tree when the checkout has no .git (Download ZIP / git archive export)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'dsh-tui-hygiene-nogit-'))
    // The guarded shape is assembled at run time so this file carries no literal of it.
    const leakText = `const p = ${JSON.stringify(['', 'home', 'alice', 'project'].join('/'))}\n`
    try {
      // A tidy export: no git index at all, while the dependency, build, release and
      // git-internal directories are present and would be walked without the skip list.
      for (const sub of ['src', 'test', 'node_modules/pkg', 'dist', 'release', '.git']) {
        mkdirSync(join(dir, sub), { recursive: true })
      }
      writeFileSync(join(dir, 'package.json'), '{ "name": "example" }\n', 'utf8')
      writeFileSync(join(dir, 'src', 'app.ts'), 'export const ok = 1\n', 'utf8')
      writeFileSync(join(dir, 'test', 'sample.test.ts'), 'export {}\n', 'utf8')
      for (const skipped of ['node_modules/pkg/index.js', 'dist/cli.js', 'release/x.js', '.git/config']) {
        writeFileSync(join(dir, skipped), leakText, 'utf8')
      }
      // A binary payload, skipped like on the git path.
      writeFileSync(join(dir, 'src', 'icon.png'), leakText, 'utf8')

      expect(insideWorkTree(dir)).toBe(false)
      expect(trackedFiles(dir)).toBeUndefined()
      expect(listScannedFiles(dir)).toEqual(['package.json', 'src/app.ts', 'test/sample.test.ts'])

      // The fallback still validates every walked file: a planted leak is reported, and the
      // skipped directories never contribute a violation.
      writeFileSync(join(dir, 'src', 'leak.ts'), leakText, 'utf8')
      const files = listScannedFiles(dir)
      expect(files).toEqual(['package.json', 'src/app.ts', 'src/leak.ts', 'test/sample.test.ts'])
      const violations = files.flatMap(file => violationsIn(file, readFileSync(join(dir, file), 'utf8')))
      expect(violations).toHaveLength(1)
      expect(violations[0]).toContain('src/leak.ts:1 embeds a machine-local home-directory path')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('flags an absolute link: or file: path only in a manifest', () => {
    const sample = `"vendor-plugin": "${`link${':/'}`}opt/vendor/plugin"`
    expect(violationsIn('package.json', sample)).toHaveLength(1)
    expect(violationsIn('profiles/example/cordis.patch.yml', sample)).toHaveLength(1)
    expect(violationsIn('src/notes.ts', sample)).toEqual([])
    // A relative or protocol URL is fine in a manifest.
    expect(violationsIn('package.json', `"repository": "https://example.com/r.git"`)).toEqual([])
  })
})
