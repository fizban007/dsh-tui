#!/usr/bin/env node
/**
 * Build and package a portable release tarball, then prove it is shippable.
 *
 * The tarball is what a target machine installs (`npm install -g ./dsh-tui-<version>.tgz`
 * followed by `dst setup`), so a packaging mistake is invisible until it is on someone
 * else's machine. This script therefore does three things and refuses to print install
 * instructions unless all three hold:
 *
 *   1. builds `dist/` from scratch (`tsc -p tsconfig.build.json` for the CLI — `src/bridge`
 *      is excluded because the bridge only ever ships as the esbuild bundle — then
 *      `scripts/build-bridge.mjs`), so the tarball never ships stale JavaScript;
 *   2. runs `npm pack --ignore-scripts --pack-destination release --json` (the build above
 *      already ran, so no lifecycle scripts may run again);
 *   3. verifies the tarball: every file a profile install needs is present, nothing local
 *      leaked in (no node_modules, no lockfiles, no research scratch, no dev-checkout
 *      profile manifests), and no packaged text file carries a personal home-directory
 *      path, a provider-internal (CGNAT / overlay-mesh) IP address or MagicDNS name, a
 *      credential-looking token, or — in a `package.json` / `cordis*.yml` manifest — an
 *      absolute `link:`/`file:` path.
 *
 * Every content pattern below is purely structural: none of them names a private string, so
 * the guard itself cannot leak what it is guarding against.
 */
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync, rmSync, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const releaseDir = join(root, 'release')

/** Files a portable install cannot work without (paths as they appear inside the tarball). */
const REQUIRED_ENTRIES = [
  'package/dist/cli.js',
  'package/dist/dsh-tui-bridge.mjs',
  'package/plugins/flare/index.js',
  'package/plugins/flare/agent.js',
  'package/plugins/flare/compaction.js',
  'package/plugins/flare/proto/continuations.proto',
  'package/plugins/emacs/index.js',
  'package/plugins/emacs/package.json',
  'package/plugins/emacs/cordis.patch.yml',
  'package/plugins/emacs/locale/en.json',
  'package/profiles/dsh-tui/plugins/progress-updates.mjs',
  'package/profiles/flare/cordis.patch.yml',
]

/** Tarball entries that must never ship: they would break portability or leak the dev setup. */
const FORBIDDEN_ENTRIES = [
  { pattern: /(^|\/)node_modules\//, why: 'installed dependencies (npm installs them on the target)' },
  { pattern: /(^|\/)\.plugin-manager\//, why: 'dsh plugin-manager runtime state' },
  { pattern: /pnpm-lock/, why: 'a lockfile' },
  { pattern: /(^|\/)research\//, why: 'local research scratch' },
  { pattern: /^package\/profiles\/dsh-tui\/package\.json$/, why: 'a dev-checkout profile manifest' },
  { pattern: /^package\/profiles\/flare\/package\.json$/, why: 'a dev-checkout profile manifest' },
  { pattern: /(^|\/)plugins\/flare\/tests\//, why: 'flare worker tests' },
  { pattern: /(^|\/)plugins\/emacs\/tests\//, why: 'emacs bridge tests' },
  { pattern: /(^|\/)dist\/bridge\//, why: 'dead per-file bridge output (the bridge ships as dist/dsh-tui-bridge.mjs)' },
]

/**
 * Content a packaged text file must never carry. Every pattern is structural: it describes a
 * shape (a home-directory path, a CGNAT address, a token prefix, a key header) and names no
 * private value, so the guard leaks nothing itself.
 */
const LEAK_PATTERNS = [
  // A home-directory path with a user segment: `/home/<name>/` or `/Users/<name>/`. Explicit
  // placeholder users, CI accounts and literal docs spellings are allowed.
  { pattern: /\/(?:home|Users)\/(?!x\b|user\b|someone\b|nobody\b|runner\b|ci\b|example\b)[a-z0-9._-]+\//i, why: 'embeds a machine-local home-directory path' },
  // RFC 6598 carrier-grade NAT — the range overlay-mesh (Tailscale-style) addresses use.
  { pattern: /\b100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d{1,3}\.\d{1,3}\b/, why: 'embeds a provider-internal (CGNAT / overlay-mesh) IP address' },
  { pattern: /\.ts\.net\b/, why: 'embeds an overlay-mesh MagicDNS name' },
  { pattern: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/, why: 'embeds a GitHub access token' },
  { pattern: /\bgithub_pat_[A-Za-z0-9_]{20,}\b/, why: 'embeds a fine-grained GitHub token' },
  { pattern: /-----BEGIN [A-Z ]*PRIVATE KEY-----/, why: 'embeds a private key block' },
]

/** A manifest (`package.json` or `cordis*.yml`) must not point at an absolute local path. */
const ABSOLUTE_MANIFEST_PATH = /\b(?:link|file):\//

/** Binary payloads are not scanned as text: an image or archive carries no prose to leak. */
const BINARY_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.ico', '.tgz', '.gz', '.zip'])

function isBinaryEntry(entry) {
  const dot = entry.lastIndexOf('.')
  return dot > entry.lastIndexOf('/') && BINARY_EXTENSIONS.has(entry.slice(dot).toLowerCase())
}

function isManifestEntry(entry) {
  const base = entry.split('/').pop() ?? ''
  return base === 'package.json' || /^cordis[^/]*\.ya?ml$/i.test(base)
}

function fail(message) {
  console.error(`pack-release: ${message}`)
  process.exit(1)
}

function run(command, args, { capture = true, maxBuffer } = {}) {
  const result = spawnSync(command, args, {
    cwd: root,
    encoding: 'utf8',
    stdio: capture ? ['ignore', 'pipe', 'pipe'] : 'inherit',
    env: process.env,
    ...(maxBuffer === undefined ? {} : { maxBuffer }),
  })
  if (result.error !== undefined) fail(`${command} could not run: ${result.error.message}`)
  return { status: result.status ?? 1, stdout: result.stdout ?? '', stderr: result.stderr ?? '' }
}

function humanSize(bytes) {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} kB`
  return `${bytes} B`
}

// ---- 1. build ---------------------------------------------------------------------------- //

console.log('pack-release: building dist/')
const tsc = join(root, 'node_modules', '.bin', 'tsc')
if (!existsSync(tsc)) fail(`missing ${tsc} (install dependencies first)`)
// Never pack a dist/ left over from an earlier build: the per-file bridge output
// (`dist/bridge/`) is dead now that `scripts/build-bridge.mjs` bundles the plugin, and a
// stale directory would ship beside the fresh bundle. A filesystem that refuses the
// recursive delete (an overlayfs mounted without `userxattr`, say) must not abort the
// build: the tarball verification below still rejects any stale `dist/bridge/` entry.
try {
  rmSync(join(root, 'dist'), { recursive: true, force: true })
} catch (error) {
  console.warn(`pack-release: could not clear dist/ (${error?.message ?? String(error)}); verifying the tarball for stale output instead`)
}
const build = run(tsc, ['-p', 'tsconfig.build.json'])
if (build.status !== 0) {
  process.stderr.write(build.stdout)
  process.stderr.write(build.stderr)
  fail('tsc failed')
}
const bridge = run(process.execPath, [join(root, 'scripts', 'build-bridge.mjs')])
if (bridge.status !== 0) {
  process.stderr.write(bridge.stdout)
  process.stderr.write(bridge.stderr)
  fail('build-bridge failed')
}
process.stdout.write(bridge.stdout)

// ---- 2. pack ----------------------------------------------------------------------------- //

mkdirSync(releaseDir, { recursive: true })
console.log('pack-release: packing release/')
const pack = run('npm', ['pack', '--ignore-scripts', '--pack-destination', releaseDir, '--json'])
if (pack.status !== 0) {
  process.stderr.write(pack.stdout)
  process.stderr.write(pack.stderr)
  fail('npm pack failed')
}

/** The tarball npm just wrote: its JSON report when readable, else the newest .tgz in release/. */
function packedTarball() {
  const text = pack.stdout.trim()
  const start = text.indexOf('[')
  if (start >= 0) {
    try {
      const report = JSON.parse(text.slice(start))
      const filename = report?.[0]?.filename
      if (typeof filename === 'string' && filename.length > 0) {
        const path = resolve(releaseDir, filename)
        if (existsSync(path)) return path
      }
    } catch {
      /* fall through to the directory scan */
    }
  }
  const candidates = readdirSync(releaseDir)
    .filter(name => name.endsWith('.tgz'))
    .map(name => join(releaseDir, name))
    .sort((left, right) => statSync(right).mtimeMs - statSync(left).mtimeMs)
  const newest = candidates[0]
  if (newest === undefined) fail('npm pack reported success but no .tgz is in release/')
  return newest
}

const tarball = packedTarball()

// ---- 3. verify --------------------------------------------------------------------------- //

const list = run('tar', ['-tzf', tarball])
if (list.status !== 0) {
  process.stderr.write(list.stderr)
  fail(`tar -tzf ${tarball} failed`)
}
const entries = list.stdout.split('\n').map(line => line.trim()).filter(line => line.length > 0)
const files = entries.filter(entry => !entry.endsWith('/'))

const missing = REQUIRED_ENTRIES.filter(entry => !entries.includes(entry))
if (missing.length > 0) fail(`tarball is missing required files: ${missing.join(', ')}`)

const violations = []
for (const entry of entries) {
  for (const rule of FORBIDDEN_ENTRIES) {
    if (rule.pattern.test(entry)) violations.push(`${entry} (${rule.why})`)
  }
}
if (violations.length > 0) fail(`tarball contains files that must not ship:\n  ${violations.join('\n  ')}`)

// Every packaged text file is scanned, not only `profiles/`: a leaked path, address or token
// can sit in a shipped source file, a bundled `dist/` artifact or a profile manifest alike.
const LEAK_SCAN_MAX_BUFFER = 64 * 1024 * 1024
for (const entry of files) {
  if (isBinaryEntry(entry)) continue
  const content = run('tar', ['-xOf', tarball, entry], { maxBuffer: LEAK_SCAN_MAX_BUFFER })
  if (content.status !== 0) {
    process.stderr.write(content.stderr)
    fail(`cannot read ${entry} out of ${tarball}`)
  }
  for (const leak of LEAK_PATTERNS) {
    if (leak.pattern.test(content.stdout)) fail(`packaged ${entry} ${leak.why}`)
  }
  if (isManifestEntry(entry) && ABSOLUTE_MANIFEST_PATH.test(content.stdout)) {
    fail(`packaged ${entry} embeds an absolute link:/ or file:/ path`)
  }
}

let label = tarball.slice(root.length + 1)
let version = ''
try {
  const manifest = run('tar', ['-xOf', tarball, 'package/package.json'])
  const parsed = JSON.parse(manifest.stdout)
  const name = typeof parsed?.name === 'string' ? parsed.name : 'dsh-tui'
  const ver = typeof parsed?.version === 'string' ? parsed.version : ''
  version = ver
  label = `${name}-${ver}.tgz`
} catch {
  /* the tarball itself is already verified; the label is cosmetic */
}

const size = statSync(tarball).size
console.log(`pack-release: ${label} — ${humanSize(size)}, ${files.length} files`)
console.log(`  ${tarball}`)
console.log('')
console.log('Install on the target machine:')
console.log(`  npm install -g ./${version.length > 0 ? label : 'dsh-tui-<version>.tgz'}`)
console.log('  dst setup --flare-url http://<host>:8001')
