/**
 * `dst setup`: write the two dsh profiles this tool owns — `dsh-tui` (plain base:
 * `@deepseek-ai/dsh-base` plus the mcp-manager row for `/mcp` visibility and our
 * progress-updates plugin) and `flare` (base + headless, plus the bundled Flare plugins
 * registered by path out of `plugins/flare/`) — into a `DSH_HOME`, so a freshly installed
 * copy works on a target machine without the dev checkout's Firecrawl plugin.
 *
 * Both profiles name their bundled plugins by absolute path in `cordis.patch.yml`, so no
 * `node_modules` link or registry install is involved; `mcp-manager` resolves from the
 * installed `dsh` runtime's dependency tree (where it exists in 0.3.x and 0.4.x), so the
 * profile needs no package dependency of its own.
 *
 * Pure filesystem composition: everything is computed first (URL validation, asset check),
 * then each profile is installed, skipped if it already exists without `--force`, or
 * replaced with `--force`. Replacing a symlink removes the link only, never its target.
 */
import { existsSync, lstatSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { urlHasCredentials } from '../core/redact.js'

export type SetupProfileName = 'dsh-tui' | 'flare'

/** The profiles `setup` knows how to install, in install order. */
export const SETUP_PROFILE_NAMES: readonly SetupProfileName[] = ['dsh-tui', 'flare']

export interface SetupOptions {
  /** This package's root: where `profiles/`, `plugins/flare/` and `dist/` live. */
  packageRoot: string
  /** The `DSH_HOME` to install into (`<dshHome>/profiles/<name>`). */
  dshHome: string
  /** Which profiles to install (default: both). */
  profiles?: readonly SetupProfileName[]
  /** Flare server endpoint written into `profiles/flare/cordis.patch.yml`'s `llm-flare`. */
  flareUrl?: string
  /** Replace a profile that already exists. */
  force?: boolean
  /** Print the summary as JSON instead of human text. */
  json?: boolean
}

export interface SetupProfileResult {
  name: SetupProfileName
  dir: string
  status: 'installed' | 'replaced' | 'skipped'
  reason?: string
  flareUrl?: string
}

export interface SetupSummary {
  dshHome: string
  packageRoot: string
  profiles: SetupProfileResult[]
}

/** Bad input (unknown profile name, malformed `--flare-url`): the caller exits 2. */
export class SetupInputError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'SetupInputError'
  }
}

/** The profile root file: an empty patch tree, exactly like the dev profiles'. */
const CORDIS_YML = `# dsh profile root — an empty entry list. The tree is composed as patches:
# each bundle in package.json's dsh.profile.bundles, then cordis.patch.yml, then any
# --patch overlays. Edit cordis.patch.yml, not this file.
[]
`

/** A relative path inside this package that `setup` needs on disk before it installs. */
const REQUIRED_ASSETS: Record<SetupProfileName, readonly string[]> = {
  'dsh-tui': ['profiles/dsh-tui/plugins/progress-updates.mjs'],
  flare: [
    'profiles/flare/cordis.patch.yml',
    'plugins/flare/index.js',
    'plugins/flare/agent.js',
    'plugins/flare/compaction.js',
  ],
}

/** The Flare plugins the profile inserts by path: row id plus the file under `plugins/flare/`. */
const FLARE_PLUGINS: readonly { id: string; file: string; disabled?: boolean }[] = [
  { id: 'llm-flare', file: 'plugins/flare/index.js' },
  { id: 'flare-agent', file: 'plugins/flare/agent.js', disabled: true },
  { id: 'flare-compaction', file: 'plugins/flare/compaction.js', disabled: true },
]

/** Single-quote a YAML scalar (`'` is written `''`). */
function yamlSingleQuote(value: string): string {
  return `'${value.replace(/'/g, "''")}'`
}

/** A YAML scalar for `value`: plain unless whitespace or a comment/quote would break it. */
function yamlScalar(value: string): string {
  return /[\s#'"]/.test(value) ? yamlSingleQuote(value) : value
}

/**
 * Normalize and validate `--flare-url`: trimmed, a parseable `http://`/`https://` URL with
 * a host, and no embedded `user:pass@` (it is written into a profile file and echoed in
 * the summary).
 *
 * The URL is checked in full — `new URL(...)` plus an explicit http/https protocol and a
 * non-empty hostname — not by its `http://` prefix alone: `http://` and `http://:8001`
 * satisfy the prefix test yet name no host, and a profile written with either holds no
 * usable endpoint, so its first probe fails with no adapter registered (review B09).
 * Validation runs before any profile directory is created, so bad input leaves the
 * `DSH_HOME` untouched.
 */
export function normalizeFlareUrl(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined
  const url = raw.trim()
  if (url.length === 0) throw new SetupInputError('--flare-url needs a value: dst setup --flare-url http://host:8001')
  if (urlHasCredentials(url)) {
    throw new SetupInputError('--flare-url must not embed credentials (scheme://user:pass@host): pass them through the environment instead')
  }
  if (!/^https?:\/\//i.test(url)) {
    throw new SetupInputError('--flare-url must start with http:// or https://')
  }
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    throw new SetupInputError('--flare-url must name a host (expected http://host:port or https://host:port)')
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new SetupInputError('--flare-url must start with http:// or https://')
  }
  if (parsed.hostname.length === 0) {
    throw new SetupInputError('--flare-url must name a host (expected http://host:port or https://host:port)')
  }
  return url
}

/** Validate and normalize the requested profile list. */
export function resolveSetupProfiles(profiles: readonly SetupProfileName[] | undefined): SetupProfileName[] {
  if (profiles === undefined || profiles.length === 0) return [...SETUP_PROFILE_NAMES]
  const out: SetupProfileName[] = []
  for (const name of profiles) {
    if (!SETUP_PROFILE_NAMES.includes(name)) {
      throw new SetupInputError(`unknown profile "${String(name)}" (choose from: ${SETUP_PROFILE_NAMES.join(', ')})`)
    }
    if (!out.includes(name)) out.push(name)
  }
  return out
}

/**
 * Point `profiles/flare/cordis.patch.yml`'s `llm-flare` row at `url`, leaving every other
 * line (and row) byte-identical. Throws when the file has no `- id: llm-flare` row — a
 * profile that names no adapter cannot be pointed anywhere.
 */
export function rewriteFlareBaseUrl(yaml: string, url: string): string {
  const lines = yaml.split('\n')
  const start = lines.findIndex(line => /^\s*-\s+id:\s*llm-flare\s*(#.*)?$/.test(line))
  if (start < 0) {
    throw new Error('cordis.patch.yml has no `- id: llm-flare` row to point at the flare server')
  }
  const entryIndent = (lines[start] ?? '').match(/^\s*/)?.[0].length ?? 0
  // The row runs until the next line that starts a sibling entry (or anything at the
  // row's own indentation that is not a comment/blank).
  let end = lines.length
  for (let index = start + 1; index < lines.length; index += 1) {
    const line = lines[index] ?? ''
    if (line.trim().length === 0 || line.trimStart().startsWith('#')) continue
    const indent = (line.match(/^\s*/)?.[0].length ?? 0) <= entryIndent
    if (indent) {
      end = index
      break
    }
  }
  const value = yamlScalar(url)
  for (let index = start + 1; index < end; index += 1) {
    const line = lines[index] ?? ''
    const match = /^(\s*)baseURL:\s*.*$/.exec(line)
    if (match !== null) {
      lines[index] = `${match[1] ?? ''}baseURL: ${value}`
      return lines.join('\n')
    }
  }
  // The row has no `baseURL:` yet: put one under its `config:` mapping (creating the
  // mapping right after the id when the row has none).
  for (let index = start + 1; index < end; index += 1) {
    const line = lines[index] ?? ''
    const match = /^(\s*)config:\s*$/.exec(line)
    if (match !== null) {
      const indent = `${match[1] ?? ''}  `
      lines.splice(index + 1, 0, `${indent}baseURL: ${value}`)
      return lines.join('\n')
    }
  }
  const rowIndent = ' '.repeat(entryIndent)
  lines.splice(start + 1, 0, `${rowIndent}  config:`, `${rowIndent}    baseURL: ${value}`)
  return lines.join('\n')
}

/** Fail before touching anything when a packaged asset `setup` needs is missing. */
export function assertPackagedAssets(packageRoot: string, profiles: readonly SetupProfileName[]): void {
  const missing: string[] = []
  for (const name of profiles) {
    for (const rel of REQUIRED_ASSETS[name]) {
      if (!existsSync(join(packageRoot, rel))) missing.push(rel)
    }
  }
  if (missing.length > 0) {
    throw new SetupInputError(`this install is missing packaged assets: ${missing.join(', ')} (run \`dst setup\` from a complete dsh-tui install or npm package)`)
  }
}

function exists(path: string): boolean {
  try {
    lstatSync(path)
    return true
  } catch {
    return false
  }
}

function writeFile(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, content, 'utf8')
}

function dshTuiPackageJson(): string {
  return `${JSON.stringify({
    name: 'dsh-profile-dsh-tui',
    private: true,
    dsh: {
      profile: {
        bundles: ['@deepseek-ai/dsh-base'],
        patchReload: 'live',
      },
    },
  }, null, 2)}\n`
}

function flarePackageJson(): string {
  return `${JSON.stringify({
    name: 'dsh-profile-flare',
    private: true,
    dsh: {
      profile: {
        bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-headless'],
      },
    },
  }, null, 2)}\n`
}

/**
 * The `- insert:` block that registers the bundled Flare plugins by absolute path, so the
 * profile needs neither a registry install nor a `node_modules` link. It is prepended to
 * the template patch, whose own rows (overrides for `llm-flare`, `flare-agent`,
 * `flare-compaction`, ...) then apply on top of the inserted rows.
 */
function flareInsertBlock(packageRoot: string): string {
  const lines = ['# Generated by dst setup. Registers the bundled Flare plugins by path.', '- insert:']
  for (const plugin of FLARE_PLUGINS) {
    lines.push(`    - id: ${plugin.id}`)
    lines.push(`      name: ${yamlSingleQuote(resolve(packageRoot, plugin.file))}`)
    if (plugin.disabled === true) lines.push('      disabled: true')
  }
  return `${lines.join('\n')}\n`
}

/**
 * Install the requested profiles under `<dshHome>/profiles`. Synchronous and side-effect
 * only on that directory: an existing profile is left untouched unless `force` is set.
 */
export function installProfiles(options: SetupOptions): SetupSummary {
  const packageRoot = resolve(options.packageRoot)
  const dshHome = resolve(options.dshHome)
  const profiles = resolveSetupProfiles(options.profiles)
  const flareUrl = normalizeFlareUrl(options.flareUrl)
  const force = options.force === true
  assertPackagedAssets(packageRoot, profiles)
  const profilesDir = join(dshHome, 'profiles')
  mkdirSync(profilesDir, { recursive: true })
  const results: SetupProfileResult[] = []
  for (const name of profiles) {
    const dir = join(profilesDir, name)
    const present = exists(dir)
    if (present && !force) {
      results.push({ name, dir, status: 'skipped', reason: 'already exists (pass --force to replace)' })
      continue
    }
    if (present) {
      // `rmSync` on a symlink removes the link itself and never follows it, so a profile
      // replaced with `--force` cannot delete a target outside DSH_HOME.
      rmSync(dir, { recursive: true, force: true })
    }
    const status: SetupProfileResult['status'] = present ? 'replaced' : 'installed'
    mkdirSync(dir, { recursive: true })
    writeFile(join(dir, 'cordis.yml'), CORDIS_YML)
    if (name === 'dsh-tui') {
      const plugin = resolve(packageRoot, 'profiles/dsh-tui/plugins/progress-updates.mjs')
      writeFile(join(dir, 'package.json'), dshTuiPackageJson())
      writeFile(join(dir, 'cordis.patch.yml'), [
        '# Generated by dst setup. Applied after @deepseek-ai/dsh-base.',
        '- insert:',
        '    - id: progress-updates',
        `      name: ${yamlSingleQuote(plugin)}`,
        '    - id: mcp-manager',
        "      name: '@deepseek-ai/dsh-mcp-manager'",
        '      inject: [credentials]',
        '',
      ].join('\n'))
      results.push({ name, dir, status })
      continue
    }
    // `flare`: the bundled Flare plugins are mounted by absolute path, exactly like the
    // `dsh-tui` profile's progress plugin — no node_modules link and no package name.
    writeFile(join(dir, 'package.json'), flarePackageJson())
    const patchSource = readFileSync(join(packageRoot, 'profiles/flare/cordis.patch.yml'), 'utf8')
    // Rewrite the template before prepending the insert block: the block's own
    // `- id: llm-flare` row is a loader entry, not the override the endpoint belongs in.
    const template = flareUrl === undefined ? patchSource : rewriteFlareBaseUrl(patchSource, flareUrl)
    writeFile(join(dir, 'cordis.patch.yml'), `${flareInsertBlock(packageRoot)}\n${template}`)
    results.push({ name, dir, status, ...(flareUrl === undefined ? {} : { flareUrl }) })
  }
  return { dshHome, packageRoot, profiles: results }
}

function printSummary(summary: SetupSummary): void {
  console.log(`dsh home:  ${summary.dshHome}`)
  console.log(`package:   ${summary.packageRoot}`)
  for (const profile of summary.profiles) {
    const mark = profile.status === 'skipped' ? '·' : '✓'
    const detail = profile.reason === undefined ? '' : ` — ${profile.reason}`
    console.log(`  ${mark} ${profile.name}  ${profile.status}  ${profile.dir}${detail}`)
    if (profile.status !== 'skipped') {
      console.log(`      next: dst -p ${profile.name}`)
      if (profile.flareUrl !== undefined) console.log(`      flare url: ${profile.flareUrl}`)
    }
  }
  const installed = summary.profiles.filter(profile => profile.status !== 'skipped')
  if (installed.length === 0) {
    console.log('\nnothing changed: every requested profile already exists (pass --force to replace)')
  }
}

/** Run `dst setup`: print the JSON or human summary, and return the process exit code. */
export async function runSetup(options: SetupOptions): Promise<number> {
  let summary: SetupSummary
  try {
    summary = installProfiles(options)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    console.error(`setup failed: ${message}`)
    return error instanceof SetupInputError ? 2 : 1
  }
  if (options.json === true) console.log(JSON.stringify(summary, null, 2))
  else printSummary(summary)
  return 0
}
