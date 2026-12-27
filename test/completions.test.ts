import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import {
  COMPLETION_FLAGS,
  COMPLETION_SHELLS,
  COMPLETION_SUBCOMMANDS,
  COMPLETION_VALUES,
  CompletionsUsageError,
  completionScript,
  parseCompletionShell,
  runCompletions,
} from '../src/commands/completions.js'

const scratchDirs: string[] = []

function scratch(prefix = 'dsh-tui-completions-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  scratchDirs.push(dir)
  return dir
}

afterEach(() => {
  while (scratchDirs.length > 0) {
    rmSync(scratchDirs.pop()!, { recursive: true, force: true })
  }
})

function haveCommand(command: string): boolean {
  const probe = spawnSync(command, ['--version'], { encoding: 'utf8' })
  return probe.error === undefined
}

const KEY_FLAGS = [
  '--profile', '-p', '--model', '-m', '--effort', '-e', '--continue', '-c',
  '--resume', '--fork', '--initial-prompt', '-i', '--worktree', '-w', '--worktree-ref',
  '--inline', '--fullscreen', '--stock', '--output-format', '--max-turns',
  '--tools', '--disallowed-tools',
]

describe('static shell completion scripts (Piece #7)', () => {
  it('parses only bash, zsh and fish (trimmed, case-insensitively)', () => {
    for (const shell of COMPLETION_SHELLS) {
      expect(parseCompletionShell(shell)).toBe(shell)
      expect(parseCompletionShell(` ${shell.toUpperCase()} `)).toBe(shell)
    }
    expect(() => parseCompletionShell(undefined)).toThrow(CompletionsUsageError)
    expect(() => parseCompletionShell('  ')).toThrow(/completions needs a shell: dst completions <bash\|zsh\|fish>/)
    expect(() => parseCompletionShell('powershell')).toThrow(/unsupported shell .*choose from: bash, zsh, fish/)
  })

  it('emits scripts covering dst and dsh-tui, every subcommand, every flag and value choices', () => {
    for (const shell of COMPLETION_SHELLS) {
      const script = completionScript(shell)
      expect(script.length, shell).toBeGreaterThan(200)
      expect(script, shell).toContain('dst')
      expect(script, shell).toContain('dsh-tui')
      for (const subcommand of COMPLETION_SUBCOMMANDS) {
        expect(script, `${shell}: subcommand ${subcommand.name}`).toContain(subcommand.name)
      }
      for (const flag of COMPLETION_FLAGS) {
        expect(script, `${shell}: --${flag.long}`).toContain(`--${flag.long}`)
        if (flag.short !== undefined) expect(script, `${shell}: -${flag.short}`).toContain(`-${flag.short}`)
      }
      for (const flag of KEY_FLAGS) {
        expect(script, `${shell}: key flag ${flag}`).toContain(flag)
      }
      // Value-choice completions for the documented enums.
      expect(script, shell).toContain(COMPLETION_VALUES.format.join(' '))
      expect(script, shell).toContain(COMPLETION_VALUES.effort.join(' '))
      expect(script, shell).toContain(COMPLETION_VALUES.shell.join(' '))
      expect(script, shell).toContain(COMPLETION_VALUES.permission.join(' '))
      // Dynamic profile completion reads config.toml and $DSH_HOME/profiles plus built-ins.
      expect(script, shell).toContain('config.toml')
      expect(script, shell).toContain('DSH_HOME')
      expect(script, shell).toContain('profiles')
      expect(script, shell).toContain('dsh-tui flare')
    }
  })

  it('passes the shell parser check for bash, zsh and fish when installed', () => {
    for (const shell of COMPLETION_SHELLS) {
      if (!haveCommand(shell)) continue
      const result = spawnSync(shell, ['-n'], { input: completionScript(shell), encoding: 'utf8' })
      expect(result.status, `${shell} -n failed: ${result.stderr}\n${result.stdout}`).toBe(0)
    }
  })

  it('runCompletions writes the script through the output seam and rejects bad shells', () => {
    const chunks: string[] = []
    expect(runCompletions({ shell: 'bash', write: chunk => chunks.push(chunk) })).toBe(0)
    expect(chunks.join('')).toBe(completionScript('bash'))
    expect(() => runCompletions({ shell: 'sh', write: () => {} })).toThrow(CompletionsUsageError)
  })

  it('stays in sync with the CLI option table and subcommand list in src/cli.ts', () => {
    const cliSource = readFileSync(fileURLToPath(new URL('../src/cli.ts', import.meta.url)), 'utf8')
    const optionsBlock = /const CLI_OPTIONS = \{([\s\S]*?)\n\} as const/.exec(cliSource)?.[1] ?? ''
    expect(optionsBlock.length).toBeGreaterThan(0)
    const cliFlags = new Set<string>()
    for (const match of optionsBlock.matchAll(/^\s*'?([a-z][a-z0-9-]*)'?\s*:\s*\{([^}]*)\}/gm)) {
      cliFlags.add(`--${match[1]}`)
      const short = /short:\s*'([^']+)'/.exec(match[2] ?? '')?.[1]
      if (short !== undefined) cliFlags.add(`-${short}`)
    }
    // Pre-extracted flags are not in CLI_OPTIONS but are part of the CLI surface.
    for (const flag of ['--worktree', '-w', '--resume', '--fork']) cliFlags.add(flag)
    const metadataFlags = new Set(
      COMPLETION_FLAGS.flatMap(flag => [
        ...(flag.short === undefined ? [] : [`-${flag.short}`]),
        `--${flag.long}`,
      ]),
    )
    for (const flag of cliFlags) {
      expect(metadataFlags.has(flag), `CLI flag ${flag} missing from completion metadata`).toBe(true)
    }
    for (const subcommand of COMPLETION_SUBCOMMANDS) {
      expect(cliSource, `CLI source missing subcommand ${subcommand.name}`).toContain(`'${subcommand.name}'`)
    }
    for (const shell of COMPLETION_SHELLS) {
      const script = completionScript(shell)
      for (const flag of cliFlags) expect(script, `${shell}: ${flag}`).toContain(flag)
      for (const subcommand of COMPLETION_SUBCOMMANDS) expect(script, `${shell}: ${subcommand.name}`).toContain(subcommand.name)
    }
  })
})

describe('dynamic profile completion reads config.toml and DSH_HOME/profiles safely', () => {
  function profileEnv(): {
    root: string
    env: NodeJS.ProcessEnv
    marker: string
  } {
    const root = scratch()
    const xdgConfigHome = join(root, 'xdg-config')
    const configDir = join(xdgConfigHome, 'dsh-tui')
    mkdirSync(configDir, { recursive: true })
    const marker = join(root, 'marker-must-not-exist')
    writeFileSync(join(configDir, 'config.toml'), [
      'default = "alpha"',
      '[profiles.alpha]',
      `dshProfile = "$(touch ${marker})"`,
      'model = "fast"',
      '[profiles."beta-two"]',
      'dshProfile = "beta"',
      "[profiles.'gamma-single']",
      'dshProfile = "gamma"',
      '[profiles.commented] # trailing comment',
      'dshProfile = "x"',
      '[profiles.bad.name]',
      'dshProfile = "x"',
      'body = "[profiles.not-a-header]"',
    ].join('\n') + '\n')
    const dshHome = join(root, 'dsh-home')
    mkdirSync(join(dshHome, 'profiles', 'delta-dir'), { recursive: true })
    writeFileSync(join(dshHome, 'profiles', 'plain-file'), 'x\n')
    return {
      root,
      marker,
      env: {
        ...process.env,
        HOME: join(root, 'home'),
        XDG_CONFIG_HOME: xdgConfigHome,
        DSH_HOME: dshHome,
        PATH: process.env.PATH ?? '',
      },
    }
  }

  const EXPECTED = ['dsh-tui', 'flare', 'alpha', 'beta-two', 'gamma-single', 'commented', 'delta-dir']

  function expectProfiles(output: string, shell: string): void {
    const lines = output.split(/\r?\n/).map(line => line.trim()).filter(line => line.length > 0)
    for (const name of EXPECTED) expect(lines, `${shell}: ${name}`).toContain(name)
    expect(lines, shell).not.toContain('bad.name')
    expect(lines, shell).not.toContain('plain-file')
    expect(lines, shell).not.toContain('not-a-header')
  }

  it('bash completes dynamic profile names (and never executes config values)', () => {
    if (!haveCommand('bash')) return
    const { root, env, marker } = profileEnv()
    const script = join(root, 'dst.bash')
    writeFileSync(script, completionScript('bash'))
    const result = spawnSync('bash', [
      '-c',
      'source "$1"; COMP_WORDS=(dst --profile ""); COMP_CWORD=2; _dst_complete; printf "%s\\n" "${COMPREPLY[@]}"',
      'bash',
      script,
    ], { encoding: 'utf8', env })
    expect(result.status, result.stderr).toBe(0)
    expectProfiles(result.stdout, 'bash')
    expect(existsSync(marker)).toBe(false)

    // `--profile=<prefix>` also completes through the same safe reader.
    const prefixResult = spawnSync('bash', [
      '-c',
      'source "$1"; COMP_WORDS=(dst --profile=); COMP_CWORD=1; _dst_complete; printf "%s\\n" "${COMPREPLY[@]}"',
      'bash',
      script,
    ], { encoding: 'utf8', env })
    expect(prefixResult.status, prefixResult.stderr).toBe(0)
    expect(prefixResult.stdout).toContain('--profile=alpha')
    expect(prefixResult.stdout).toContain('--profile=delta-dir')
    expect(existsSync(marker)).toBe(false)
  })

  it('bash completes subcommands, tui prompts and completions shells', () => {
    if (!haveCommand('bash')) return
    const script = join(scratch(), 'dst.bash')
    writeFileSync(script, completionScript('bash'))
    const subcommands = spawnSync('bash', [
      '-c', 'source "$1"; COMP_WORDS=(dst c); COMP_CWORD=1; _dst_complete; printf "%s\\n" "${COMPREPLY[@]}"', 'bash', script,
    ], { encoding: 'utf8' })
    expect(subcommands.status, subcommands.stderr).toBe(0)
    expect(subcommands.stdout).toContain('completions')

    const shells = spawnSync('bash', [
      '-c', 'source "$1"; COMP_WORDS=(dst completions ""); COMP_CWORD=2; _dst_complete; printf "%s\\n" "${COMPREPLY[@]}"', 'bash', script,
    ], { encoding: 'utf8' })
    expect(shells.status, shells.stderr).toBe(0)
    for (const shell of COMPLETION_VALUES.shell) expect(shells.stdout).toContain(shell)
  })

  it('zsh reads dynamic profile names safely', () => {
    if (!haveCommand('zsh')) return
    const { root, env, marker } = profileEnv()
    const script = join(root, 'dst.zsh')
    writeFileSync(script, completionScript('zsh'))
    const result = spawnSync('zsh', ['-c', 'source "$1"; _dst_profiles', 'zsh', script], { encoding: 'utf8', env })
    expect(result.status, result.stderr).toBe(0)
    expectProfiles(result.stdout, 'zsh')
    expect(existsSync(marker)).toBe(false)
  })

  it('fish reads dynamic profile names safely and registers completions', () => {
    if (!haveCommand('fish')) return
    const { root, env, marker } = profileEnv()
    const script = join(root, 'dst.fish')
    writeFileSync(script, completionScript('fish'))
    const result = spawnSync('fish', ['-c', 'source "$DST_SCRIPT"; __dst_profiles'], {
      encoding: 'utf8',
      env: { ...env, DST_SCRIPT: script },
    })
    expect(result.status, result.stderr).toBe(0)
    expectProfiles(result.stdout, 'fish')
    expect(existsSync(marker)).toBe(false)

    const complete = spawnSync('fish', ['-c', 'source "$DST_SCRIPT"; complete -C "dst --profile "'], {
      encoding: 'utf8',
      env: { ...env, DST_SCRIPT: script },
    })
    expect(complete.status, complete.stderr).toBe(0)
    expect(complete.stdout).toContain('alpha')
  })
})
