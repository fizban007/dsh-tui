#!/usr/bin/env node
/**
 * Build and package a portable release tarball, then prove it is shippable.
 *
 * The tarball is what a target machine installs (`npm install -g ./dsh-tui-<version>.tgz`
 * followed by `dsh-tui setup`), so a packaging mistake is invisible until it is on someone
 * else's machine. This script therefore does three things and refuses to print install
 * instructions unless all three hold:
 *
 *   1. builds `dist/` from scratch (`tsc -p tsconfig.build.json` for the CLI — `src/bridge`
 *      is excluded because the bridge only ever ships as the esbuild bundle — then
 *      `scripts/build-bridge.mjs`), so the tarball never ships stale JavaScript;
 *   2. runs `npm pack --ignore-scripts --pack-destination release --json` (the build above
 *      already ran, so no lifecycle scripts may run again);
 *   3. verifies the tarball: every file a profile install needs is present, nothing local
 *      leaked in (no firecrawl bundle, no node_modules, no lockfiles, no research scratch,
 *      no dev-checkout profile manifests), and no packaged `profiles/` file mentions a
 *      machine-local path, the removed firecrawl bundle or the removed `dsh-flare`
 *      package name (Flare ships as `plugins/flare/`, mounted by path).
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
  'package/profiles/dsh-tui/plugins/progress-updates.mjs',
  'package/profiles/flare/cordis.patch.yml',
]

/** Tarball entries that must never ship: they would break portability or leak the dev setup. */
const FORBIDDEN_ENTRIES = [
  { pattern: /firecrawl/i, why: 'the removed custom-web bundle' },
  { pattern: /(^|\/)node_modules\//, why: 'installed dependencies (npm installs them on the target)' },
  { pattern: /(^|\/)\.plugin-manager\//, why: 'dsh plugin-manager runtime state' },
  { pattern: /pnpm-lock/, why: 'a lockfile' },
  { pattern: /(^|\/)research\//, why: 'local research scratch' },
  { pattern: /^package\/profiles\/dsh-tui\/package\.json$/, why: "the dev checkout's firecrawl-enabled dsh-tui profile manifest" },
  { pattern: /^package\/profiles\/flare\/package\.json$/, why: "the dev checkout's machine-linked flare profile manifest" },
  { pattern: /(^|\/)plugins\/flare\/tests\//, why: 'flare worker tests' },
  { pattern: /(^|\/)dist\/bridge\//, why: 'dead per-file bridge output (the bridge ships as dist/dsh-tui-bridge.mjs)' },
]

/** Text a packaged `profiles/` file must never contain: local paths and removed names. */
const LEAK_PATTERNS = [
  { pattern: /firecrawl/i, why: 'mentions the removed custom-web bundle' },
  { pattern: /@alex\/dsh-flare/, why: 'names the removed dsh-flare package (Flare now ships as plugins/flare/)' },
  { pattern: /\/home\//, why: 'embeds a machine-local /home/ path' },
  { pattern: /\b100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d{1,3}\.\d{1,3}\b/, why: 'embeds a private CGNAT/Tailscale IP address' },
]

function fail(message) {
  console.error(`pack-release: ${message}`)
  process.exit(1)
}

function run(command, args, { capture = true } = {}) {
  const result = spawnSync(command, args, {
    cwd: root,
    encoding: 'utf8',
    stdio: capture ? ['ignore', 'pipe', 'pipe'] : 'inherit',
    env: process.env,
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

for (const entry of files) {
  if (!entry.startsWith('package/profiles/')) continue
  const content = run('tar', ['-xOf', tarball, entry])
  if (content.status !== 0) {
    process.stderr.write(content.stderr)
    fail(`cannot read ${entry} out of ${tarball}`)
  }
  for (const leak of LEAK_PATTERNS) {
    if (leak.pattern.test(content.stdout)) fail(`packaged ${entry} ${leak.why}`)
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
console.log('  dsh-tui setup --flare-url http://<host>:8001')
