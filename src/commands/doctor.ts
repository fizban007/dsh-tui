/**
 * `dst doctor [--json]`: a fast, purely offline diagnostic of the machine's runtime,
 * dsh installation, profiles, git, clipboard/terminal setup and Flare's Linux prerequisites.
 *
 * Every check is emitted as `ok` / `warn` / `fail` (plus `info` for the OSC 52 clipboard
 * fallback) with a one-line hint when action is useful. Hard requirements are Node.js >= 24
 * and a working `dsh` binary: only those fail the command; warnings keep exit code 0.
 *
 * No network calls, no bridge startup and no config/dsh child process besides
 * `dsh --version` and `git --version`. All filesystem/process/env inputs are injectable so
 * tests and callers can run it deterministically.
 */
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { configPath, expandHome, validateConfigText } from '../config.js'
import { detectClipboardTool } from '../core/clipboard.js'
import { resolveNotifyProtocol } from '../core/notify.js'
import { effectiveSecretValues, redactSecrets } from '../core/redact.js'
import type { Span } from '../ui/text.js'
import { loadThemeConfig } from '../ui/custom-themes.js'

export type DoctorStatus = 'ok' | 'warn' | 'fail' | 'info'

export type DoctorCheckId = 'node' | 'dsh' | 'dsh-home' | 'git' | 'clipboard' | 'terminal' | 'overlayfs'

export interface DoctorCheck {
  id: DoctorCheckId
  label: string
  status: DoctorStatus
  summary: string
  detail?: string
  hint?: string
}

export interface DoctorReport {
  ok: boolean
  checks: DoctorCheck[]
}

/** Result of one injected `--version` runner call. */
export interface DoctorExecResult {
  ok: boolean
  stdout?: string
  stderr?: string
  error?: string
  status?: number | null
}

/** Injectable process runner (defaults to `spawnSync` with a timeout). */
export type DoctorExec = (
  command: string,
  args: readonly string[],
  options: { env: NodeJS.ProcessEnv; timeoutMs?: number },
) => DoctorExecResult

/** Filesystem view used by the checks (all methods are synchronous and offline). */
export interface DoctorFs {
  exists(path: string): boolean
  isFile(path: string): boolean
  isDirectory(path: string): boolean
  size(path: string): number
  read(path: string): string
  readDir(path: string): string[]
}

export interface DoctorOptions {
  env?: NodeJS.ProcessEnv
  platform?: NodeJS.Platform
  nodeVersion?: string
  stdinIsTTY?: boolean
  stdoutIsTTY?: boolean
  /** Override for `--dsh-home` (expanded against the injected env). */
  dshHome?: string
  exec?: DoctorExec
  findExecutable?: (command: string, env: NodeJS.ProcessEnv) => string | undefined
  fs?: Partial<DoctorFs>
  json?: boolean
  /** Where the rendered report goes (defaults to `console.log`). */
  write?: (text: string) => void
  /** Active working directory, when started from the TUI (shown in the DSH_HOME detail). */
  cwd?: string
  /** Active dsh profile name, when started from the TUI (shown in the DSH_HOME detail). */
  dshProfile?: string
  /** Receives the collected (already redacted) report, e.g. for the TUI info card. */
  onReport?: (report: DoctorReport) => void
}

const UNTESTED_DSH_HINT = 'tested with @deepseek-ai/dsh 0.3.x and 0.4.x'

function defaultFs(): DoctorFs {
  return {
    exists: path => existsSync(path),
    isFile: path => {
      try {
        return statSync(path).isFile()
      } catch {
        return false
      }
    },
    isDirectory: path => {
      try {
        return statSync(path).isDirectory()
      } catch {
        return false
      }
    },
    size: path => statSync(path).size,
    read: path => readFileSync(path, 'utf8'),
    readDir: path => readdirSync(path),
  }
}

function defaultExec(command: string, args: readonly string[], options: { env: NodeJS.ProcessEnv; timeoutMs?: number }): DoctorExecResult {
  const result = spawnSync(command, [...args], {
    encoding: 'utf8',
    env: options.env,
    timeout: options.timeoutMs ?? 5000,
    windowsHide: true,
  })
  const stdout = typeof result.stdout === 'string' ? result.stdout : ''
  const stderr = typeof result.stderr === 'string' ? result.stderr : ''
  if (result.error !== undefined) {
    return { ok: false, stdout, stderr, error: result.error.message, status: result.status }
  }
  return { ok: result.status === 0, stdout, stderr, status: result.status }
}

function pathSeparator(platform: NodeJS.Platform): string {
  return platform === 'win32' ? ';' : ':'
}

function defaultFindExecutable(fs: DoctorFs, platform: NodeJS.Platform): (command: string, env: NodeJS.ProcessEnv) => string | undefined {
  return (command, env) => {
    if (command.length === 0) return undefined
    if (command.includes('/') || command.includes('\\')) return fs.isFile(command) ? command : undefined
    const rawPath = env.PATH ?? env.Path ?? ''
    if (rawPath.length === 0) return undefined
    const extensions = platform === 'win32'
      ? (env.PATHEXT ?? '.EXE;.CMD;.BAT;.COM').split(';').filter(ext => ext.length > 0)
      : ['']
    for (const dir of rawPath.split(pathSeparator(platform))) {
      if (dir.length === 0) continue
      for (const extension of extensions) {
        const candidate = join(dir, `${command}${extension}`)
        if (fs.isFile(candidate)) return candidate
      }
    }
    return undefined
  }
}

const UNSAFE_DISPLAY = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u200B\u200E\u200F\u202A-\u202E\u2060-\u2064\u2066-\u206F\uFEFF]/gu

function boundText(text: string, max: number): string {
  if (text.length <= max) return text
  let cut = text.slice(0, Math.max(0, max - 1))
  const last = cut.charCodeAt(cut.length - 1)
  if (last >= 0xd800 && last <= 0xdbff) cut = cut.slice(0, -1)
  return `${cut.trimEnd()}…`
}

function cleanLine(text: string, max = 240): string {
  return boundText(text.replace(UNSAFE_DISPLAY, ' ').replace(/\s+/gu, ' ').trim(), max)
}

function cleanDetail(lines: readonly string[], maxLines = 6, maxLine = 240): string {
  return lines
    .filter(line => line.length > 0)
    .map(line => cleanLine(line, maxLine))
    .slice(0, maxLines)
    .join('\n')
}

function detectColorSupport(env: NodeJS.ProcessEnv): string {
  if ((env.NO_COLOR ?? '').length > 0) return 'none (NO_COLOR)'
  const term = (env.TERM ?? '').trim().toLowerCase()
  if (term.length === 0 || term === 'dumb') return 'none'
  const colorterm = (env.COLORTERM ?? '').trim().toLowerCase()
  if (colorterm.includes('truecolor') || colorterm.includes('24bit') || term.includes('truecolor')) return 'truecolor'
  if (term.includes('256color')) return '256'
  const program = (env.TERM_PROGRAM ?? '').trim().toLowerCase()
  if (['iterm.app', 'iterm2', 'wezterm', 'ghostty', 'vscode', 'apple_terminal', 'kitty'].includes(program)) {
    return 'truecolor'
  }
  if (term.includes('color') || program.length > 0) return 'basic'
  return 'none'
}

function detectMultiplexer(env: NodeJS.ProcessEnv): string {
  if ((env.TMUX ?? '').trim().length > 0) return 'tmux'
  if ((env.STY ?? '').trim().length > 0) return 'screen'
  const term = (env.TERM ?? '').trim().toLowerCase()
  if (term.startsWith('tmux')) return 'tmux'
  if (term.startsWith('screen')) return 'screen'
  return 'none'
}

function firstNonEmptyLine(result: DoctorExecResult): string {
  const output = `${result.stderr ?? ''}\n${result.stdout ?? ''}\n${result.error ?? ''}`
  return output.split(/\r?\n/).map(line => line.trim()).find(line => line.length > 0) ?? ''
}

function errorLine(result: DoctorExecResult): string {
  return cleanLine(result.error ?? firstNonEmptyLine(result), 200)
}

function homeDirectory(env: NodeJS.ProcessEnv): string {
  return env.HOME ?? env.USERPROFILE ?? homedir()
}

/**
 * Collect every doctor check. Pure aside from the injected runner/filesystem/env; never
 * throws on a missing binary, unreadable config or malformed output.
 */
export function collectDoctorReport(options: DoctorOptions = {}): DoctorReport {
  const env: NodeJS.ProcessEnv = options.env ?? process.env
  const platform = options.platform ?? process.platform
  const fs: DoctorFs = { ...defaultFs(), ...(options.fs ?? {}) }
  const exec = options.exec ?? defaultExec
  const findExecutable = options.findExecutable ?? defaultFindExecutable(fs, platform)
  const safeExec = (command: string, args: readonly string[], timeoutMs: number): DoctorExecResult => {
    try {
      return exec(command, args, { env, timeoutMs })
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) }
    }
  }
  const findSafe = (command: string): string | undefined => {
    try {
      const found = findExecutable(command, env)
      return typeof found === 'string' && found.length > 0 ? found : undefined
    } catch {
      return undefined
    }
  }
  const secrets = effectiveSecretValues({}, { ...env, HOME: homeDirectory(env) })
  const redact = (text: string): string => redactSecrets(text, secrets)
  const one = (text: string, max = 240): string => cleanLine(redact(text), max)
  const detail = (lines: readonly string[], maxLines = 6, maxLine = 240): string | undefined => {
    const cleaned = cleanDetail(lines.map(line => redact(line)), maxLines, maxLine)
    return cleaned.length > 0 ? cleaned : undefined
  }
  const checks: DoctorCheck[] = []
  const add = (
    id: DoctorCheckId,
    label: string,
    status: DoctorStatus,
    summary: string,
    lines: readonly string[] = [],
    hint?: string,
  ): void => {
    const safeDetail = detail(lines)
    checks.push({
      id,
      label,
      status,
      summary: one(summary, 240),
      ...(safeDetail === undefined ? {} : { detail: safeDetail }),
      ...(hint === undefined || hint.length === 0 ? {} : { hint: one(hint, 240) }),
    })
  }

  // 1. Node.js runtime: hard requirement >= 24.
  const nodeVersion = one(options.nodeVersion ?? process.versions.node, 80)
  const nodeMatch = /^v?(\d+)\.(\d+)\.(\d+)/.exec(nodeVersion)
  const nodeMajor = nodeMatch === null ? Number.NaN : Number(nodeMatch[1])
  if (!Number.isFinite(nodeMajor)) {
    add('node', 'Node.js', 'fail', `could not determine Node.js version (${nodeVersion || 'unknown'})`,
      [], 'upgrade to Node.js >= 24')
  } else if (nodeMajor < 24) {
    add('node', 'Node.js', 'fail', `Node.js ${nodeVersion} (requires >= 24)`,
      [], 'upgrade Node.js to version 24 or newer')
  } else {
    add('node', 'Node.js', 'ok', `Node.js ${nodeVersion}`)
  }

  // 2. dsh CLI: hard requirement (missing fails; an untested/unparseable version warns).
  const explicitDsh = typeof env.DSH_TUI_DSH_BIN === 'string' && env.DSH_TUI_DSH_BIN.trim().length > 0
    ? env.DSH_TUI_DSH_BIN.trim()
    : undefined
  const dshPath = explicitDsh === undefined
    ? findSafe('dsh')
    : (fs.isFile(explicitDsh) || fs.exists(explicitDsh) ? explicitDsh : undefined)
  if (dshPath === undefined) {
    add('dsh', 'dsh CLI', 'fail',
      explicitDsh === undefined ? 'dsh CLI not found on PATH' : `dsh CLI not found at ${explicitDsh}`,
      [], 'install @deepseek-ai/dsh (npm install -g @deepseek-ai/dsh) or add dsh to PATH')
  } else {
    const versionRun = safeExec(dshPath, ['--version'], 5000)
    if (!versionRun.ok) {
      add('dsh', 'dsh CLI', 'warn',
        `dsh found at ${dshPath}, version unavailable`,
        [errorLine(versionRun)],
        'run `dsh --version` to check the installation')
    } else {
      const output = `${versionRun.stdout ?? ''}\n${versionRun.stderr ?? ''}`
      const versionMatch = /(\d+)\.(\d+)\.(\d+)(?:-[0-9A-Za-z.-]+)?/.exec(output)
      if (versionMatch === null) {
        add('dsh', 'dsh CLI', 'warn',
          `dsh found at ${dshPath}, version not recognized`,
          [firstNonEmptyLine(versionRun)],
          'run `dsh --version` to check the installation')
      } else {
        const dshVersion = versionMatch[0]
        const major = Number(versionMatch[1])
        const minor = Number(versionMatch[2])
        const tested = major === 0 && (minor === 3 || minor === 4)
        if (tested) {
          add('dsh', 'dsh CLI', 'ok', `dsh ${dshVersion} at ${dshPath}`)
        } else {
          add('dsh', 'dsh CLI', 'warn',
            `dsh ${dshVersion} at ${dshPath} (untested version)`,
            [], UNTESTED_DSH_HINT)
        }
      }
    }
  }

  // 3. DSH_HOME, installed profiles and config.toml warnings.
  const rawDshHome = options.dshHome?.trim() || env.DSH_HOME?.trim() || join(homeDirectory(env), '.dsh')
  const dshHome = resolve(expandHome(rawDshHome, env))
  const profileLines: string[] = []
  const profileHints: string[] = []
  let profileWarn = false
  const profilesDir = join(dshHome, 'profiles')
  if (!fs.isDirectory(dshHome)) {
    profileWarn = true
    profileLines.push(`DSH_HOME directory not found: ${dshHome}`)
    profileHints.push('run `dst setup` to create DSH_HOME and profiles')
  }
  let installedProfiles: string[] = []
  try {
    if (fs.isDirectory(profilesDir)) {
      installedProfiles = fs.readDir(profilesDir)
        .filter(entry => entry !== 'node_modules' && !entry.startsWith('.') && fs.isDirectory(join(profilesDir, entry)))
        .sort()
    }
  } catch (error) {
    profileWarn = true
    profileLines.push(`profiles directory unreadable: ${error instanceof Error ? error.message : String(error)}`)
    profileHints.push(`check permissions on ${profilesDir}`)
  }
  const expectedProfiles = ['dsh-tui', 'flare']
  const missingProfiles = expectedProfiles.filter(name => !installedProfiles.includes(name))
  if (missingProfiles.length > 0) {
    profileWarn = true
    profileLines.push(`profiles: ${installedProfiles.length > 0 ? installedProfiles.join(', ') : 'none'} (missing ${missingProfiles.join(', ')})`)
    profileHints.push('run `dst setup` to install the dsh-tui and flare profiles')
  } else {
    profileLines.push(`profiles: ${installedProfiles.join(', ')}`)
  }
  const configFile = configPath(env)
  if (!fs.exists(configFile)) {
    profileLines.push('config.toml: not present (using defaults)')
  } else {
    let text: string | undefined
    try {
      text = fs.read(configFile)
    } catch (error) {
      profileWarn = true
      profileLines.push(`config.toml: unreadable (${error instanceof Error ? error.message : String(error)})`)
      profileHints.push(`check permissions on ${configFile}`)
    }
    if (text !== undefined) {
      const configWarnings: string[] = []
      try {
        const themeConfig = loadThemeConfig(env, {
          exists: path => path === configFile ? true : fs.exists(path),
          size: path => path === configFile ? Buffer.byteLength(text!, 'utf8') : fs.size(path),
          read: path => path === configFile ? text! : fs.read(path),
        })
        configWarnings.push(...themeConfig.warnings)
      } catch (error) {
        configWarnings.push(`config ${configFile}: ${error instanceof Error ? error.message : String(error)}`)
      }
      const configError = validateConfigText(text, configFile)
      if (configError !== undefined) configWarnings.push(configError)
      if (configWarnings.length > 0) {
        profileWarn = true
        profileLines.push(`config.toml: ${configWarnings.join('; ')}`)
        profileHints.push(`fix ${configFile}`)
      } else {
        profileLines.push('config.toml: parsed cleanly')
      }
    }
  }
  add(
    'dsh-home',
    'DSH_HOME & profiles',
    profileWarn ? 'warn' : 'ok',
    `DSH_HOME: ${dshHome}`,
    [
      ...profileLines,
      ...(typeof options.dshProfile === 'string' && options.dshProfile.trim().length > 0
        ? [`active dsh profile: ${one(options.dshProfile.trim(), 80)}`]
        : []),
      ...(typeof options.cwd === 'string' && options.cwd.trim().length > 0
        ? [`cwd: ${one(resolve(expandHome(options.cwd.trim(), env)), 240)}`]
        : []),
    ],
    profileHints.join('; '),
  )

  // 4. git: warn when missing; /diff and /rewind rely on it.
  const gitPath = findSafe('git')
  if (gitPath === undefined) {
    add('git', 'git', 'warn', 'git not found on PATH',
      [], 'install git for /diff and /rewind')
  } else {
    const gitRun = safeExec(gitPath, ['--version'], 3000)
    if (!gitRun.ok) {
      add('git', 'git', 'warn', `git found at ${gitPath}, version unavailable`,
        [errorLine(gitRun)], 'run `git --version` to check the installation')
    } else {
      const output = `${gitRun.stdout ?? ''}\n${gitRun.stderr ?? ''}`
      const versionMatch = /git version\s+([^\s]+)/i.exec(output)
      if (versionMatch === null) {
        add('git', 'git', 'warn', `git found at ${gitPath}, version not recognized`,
          [firstNonEmptyLine(gitRun)], 'run `git --version` to check the installation')
      } else {
        add('git', 'git', 'ok', `git version ${versionMatch[1]} at ${gitPath}`)
      }
    }
  }

  // 5. Clipboard: native helper when present, otherwise the OSC 52 fallback.
  const clipboard = detectClipboardTool(findSafe)
  if (clipboard.kind === 'native') {
    add('clipboard', 'Clipboard', 'ok',
      `native clipboard: ${clipboard.command} at ${clipboard.path}`)
  } else {
    add('clipboard', 'Clipboard', 'info', 'OSC 52 fallback',
      ['no wl-copy, xclip, xsel or pbcopy found on PATH'],
      'OSC 52 works over SSH and tmux; install wl-clipboard, xclip or xsel for faster native copies')
  }

  // 6. Terminal: TERM/TERM_PROGRAM, TTY, color support, multiplexer and notification protocol.
  const term = one(env.TERM ?? '', 60) || '(unset)'
  const termProgram = one(env.TERM_PROGRAM ?? '', 60) || '(unset)'
  const stdinTTY = options.stdinIsTTY ?? process.stdin.isTTY === true
  const stdoutTTY = options.stdoutIsTTY ?? process.stdout.isTTY === true
  const tty = stdinTTY && stdoutTTY
  const color = detectColorSupport(env)
  const multiplexer = detectMultiplexer(env)
  const notificationProtocol = resolveNotifyProtocol('auto', env)
  const interactive = tty && term !== '(unset)' && term.toLowerCase() !== 'dumb'
  const terminalHint = interactive
    ? undefined
    : !tty
      ? 'run dst in an interactive terminal (stdin/stdout TTY) for the full TUI'
      : 'set TERM to a color-capable terminal (e.g. xterm-256color)'
  add(
    'terminal',
    'Terminal',
    interactive ? 'ok' : 'warn',
    `TERM=${term} · TERM_PROGRAM=${termProgram} · tty=${tty ? 'yes' : 'no'} · color=${color}`,
    [`tty: stdin=${stdinTTY ? 'yes' : 'no'} · stdout=${stdoutTTY ? 'yes' : 'no'}`,
      `multiplexer: ${multiplexer} · notifications: auto → ${notificationProtocol}`],
    terminalHint,
  )

  // 7. Linux OverlayFS prerequisite: `unshare` on PATH for Flare modify workers.
  if (platform !== 'linux') {
    add('overlayfs', 'OverlayFS', 'ok', `not Linux (${platform}; skipped)`,
      ['overlayfs prerequisite only applies on Linux'])
  } else {
    const unsharePath = findSafe('unshare')
    if (unsharePath === undefined) {
      add('overlayfs', 'OverlayFS', 'warn', 'unshare not found on PATH',
        ['required by Flare modify workers (overlayfs/user namespaces)'],
        'install util-linux for Flare modify workers, or use read-only scout/audit')
    } else {
      add('overlayfs', 'OverlayFS', 'ok', `unshare available at ${unsharePath}`,
        ['required by Flare modify workers (overlayfs/user namespaces)'])
    }
  }

  return { ok: checks.every(check => check.status !== 'fail'), checks }
}

const STATUS_TAG: Record<DoctorStatus, string> = {
  ok: 'ok',
  warn: 'warn',
  fail: 'fail',
  info: 'info',
}

/** Render one doctor report as a compact human-readable text block. */
export function formatDoctorReport(report: DoctorReport): string {
  const lines: string[] = []
  for (const check of report.checks) {
    lines.push(`[${STATUS_TAG[check.status]}] ${check.label}: ${check.summary}`)
    if (check.detail !== undefined) {
      for (const line of check.detail.split('\n')) lines.push(`       ${line}`)
    }
    if (check.hint !== undefined) lines.push(`       hint: ${check.hint}`)
  }
  lines.push(report.ok ? 'doctor: ok' : 'doctor: failed (fix the fail checks above)')
  return lines.join('\n')
}

const DOCTOR_BADGE: Record<DoctorStatus, { mark: string; color: string }> = {
  ok: { mark: '✓', color: 'ok' },
  warn: { mark: '!', color: 'warn' },
  fail: { mark: '✗', color: 'err' },
  info: { mark: 'i', color: 'dim' },
}

const MAX_CARD_CHECKS = 40
const MAX_CARD_DETAIL_LINES = 6

function cardStatus(value: unknown): DoctorStatus {
  return value === 'ok' || value === 'warn' || value === 'fail' || value === 'info' ? value : 'info'
}

/**
 * Render a doctor report as the bounded transcript info card used by the in-TUI
 * `/doctor` command. The values are already redacted by {@link collectDoctorReport};
 * this only cleans and bounds them, so redaction tokens pass through untouched.
 */
export function doctorCardLines(report: DoctorReport): Span[][] {
  const checks = Array.isArray(report?.checks) ? report.checks : []
  const shown = checks.slice(0, MAX_CARD_CHECKS)
  const counts = { ok: 0, warn: 0, fail: 0, info: 0 }
  for (const check of checks) counts[cardStatus(check?.status)] += 1
  const header = `Doctor (${checks.length} check${checks.length === 1 ? '' : 's'} · ${counts.ok} ok · ${counts.warn} warn · ${counts.fail} fail${counts.info > 0 ? ` · ${counts.info} info` : ''})`
  const rows: Span[][] = [[{ text: header, color: 'accent', bold: true }]]
  const labelWidth = Math.min(28, Math.max(8, ...shown.map(check => cleanLine(check?.label ?? '', 60).length)))
  for (const check of shown) {
    const status = cardStatus(check?.status)
    const badge = DOCTOR_BADGE[status]
    const label = cleanLine(check?.label ?? '', 60) || cleanLine(check?.id ?? '', 60) || 'check'
    const summary = cleanLine(check?.summary ?? '', 240)
    rows.push([
      { text: '  ' },
      { text: badge.mark, color: badge.color, bold: true },
      { text: ' ' },
      { text: label.padEnd(labelWidth), bold: true },
      ...(summary.length > 0 ? [{ text: '  ' }, { text: summary }] : []),
    ])
    const detail = typeof check?.detail === 'string' ? check.detail : ''
    const detailLines = detail.split('\n').map(line => cleanLine(line, 240)).filter(line => line.length > 0)
    for (const line of detailLines.slice(0, MAX_CARD_DETAIL_LINES)) {
      rows.push([{ text: `    ${' '.repeat(Math.min(labelWidth, 24))}  ` }, { text: line, dim: true }])
    }
    if (detailLines.length > MAX_CARD_DETAIL_LINES) {
      rows.push([{ text: `      … +${detailLines.length - MAX_CARD_DETAIL_LINES} more`, dim: true }])
    }
    const hint = typeof check?.hint === 'string' ? cleanLine(check.hint, 240) : ''
    if (hint.length > 0) {
      rows.push([
        { text: '      hint: ', dim: true },
        { text: hint, color: status === 'fail' ? 'err' : status === 'warn' ? 'warn' : 'dim' },
      ])
    }
  }
  if (checks.length > shown.length) {
    rows.push([{ text: `  … +${checks.length - shown.length} more`, dim: true }])
  }
  const ok = report?.ok === true
  rows.push([{ text: ok ? 'doctor: ok' : 'doctor: failed', color: ok ? 'ok' : 'err', bold: true }])
  return rows
}

/** Run `dst doctor`: emit JSON or text and return 1 only when a hard requirement fails. */
export async function runDoctor(options: DoctorOptions = {}): Promise<number> {
  const report = collectDoctorReport(options)
  try { options.onReport?.(report) } catch { /* a display callback must not break diagnostics */ }
  const write = options.write ?? ((text: string) => { console.log(text) })
  if (options.json === true) write(JSON.stringify(report, null, 2))
  else write(formatDoctorReport(report))
  return report.ok ? 0 : 1
}
