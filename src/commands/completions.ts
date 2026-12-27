/**
 * Zero-dependency, offline static shell completions for `dst` (and its `dsh-tui` alias):
 * `dst completions <bash|zsh|fish>`.
 *
 * The scripts are emitted from one metadata table so the subcommands, flags and value
 * choices stay in sync with `src/cli.ts`. Profile-name completion is dynamic at shell
 * completion time: it reads `[profiles.<name>]` table headers from
 * `$XDG_CONFIG_HOME/dsh-tui/config.toml` (falling back to `~/.config/...`), lists
 * directories under `$DSH_HOME/profiles/` (falling back to `~/.dsh/profiles`), and always
 * includes the built-in `dsh-tui` and `flare` profiles. The config file is only ever read
 * as data (awk/sed, never sourced or evaluated), so a profile table body cannot run code.
 */

export const COMPLETION_SHELLS = ['bash', 'zsh', 'fish'] as const
export type CompletionShell = (typeof COMPLETION_SHELLS)[number]

export class CompletionsUsageError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'CompletionsUsageError'
  }
}

export interface CompletionSubcommand {
  name: string
  description: string
}

/** Top-level subcommands advertised in the completion scripts. */
export const COMPLETION_SUBCOMMANDS: readonly CompletionSubcommand[] = [
  { name: 'tui', description: 'start the interactive UI' },
  { name: 'exec', description: 'headless one-shot run' },
  { name: 'probe', description: 'inspect route capabilities and diagnostics' },
  { name: 'raw', description: 'protocol debugger that prints raw notifications' },
  { name: 'setup', description: 'install the dsh-tui and flare profiles' },
  { name: 'update', description: 'upgrade dsh-tui to the latest release' },
  { name: 'doctor', description: 'offline environment profile and terminal diagnostics' },
  { name: 'completions', description: 'print a shell completion script' },
  { name: 'help', description: 'show help' },
]

/** Argument kinds that get dedicated value completion. */
export type CompletionArgKind =
  | 'profile'
  | 'format'
  | 'effort'
  | 'permission'
  | 'only'
  | 'file'
  | 'dir'
  | 'value'
  | 'optional'

export interface CompletionFlag {
  long: string
  short?: string
  description: string
  arg?: CompletionArgKind
  repeatable?: boolean
}

/**
 * Every option accepted by `src/cli.ts` (including the pre-extracted `-w/--worktree`,
 * `--resume` and `--fork`) plus `--help`/`--version`.
 */
export const COMPLETION_FLAGS: readonly CompletionFlag[] = [
  { long: 'profile', short: 'p', description: 'launch profile', arg: 'profile' },
  { long: 'provider', description: 'override provider route', arg: 'value' },
  { long: 'model', short: 'm', description: 'override model', arg: 'value' },
  { long: 'effort', short: 'e', description: 'override reasoning effort', arg: 'effort' },
  { long: 'cwd', description: 'workspace directory', arg: 'dir' },
  { long: 'dsh-home', description: 'DSH_HOME for the child', arg: 'dir' },
  { long: 'stock', description: 'use the stock SDK server instead of the bridge' },
  { long: 'json', description: 'machine-readable output' },
  { long: 'yes', description: 'auto-approve approval requests in raw mode' },
  { long: 'allow-truncated', description: 'raw exit 0 on a truncated answer' },
  { long: 'overlay', description: 'print the generated overlay' },
  { long: 'inline', description: 'use the inline scrollback UI' },
  { long: 'fullscreen', description: 'use the fullscreen TUI' },
  { long: 'continue', short: 'c', description: 'continue the most recent session' },
  { long: 'resume', description: 'resume a session by id or title' },
  { long: 'fork', description: 'fork a stored session at startup' },
  { long: 'initial-prompt', short: 'i', description: 'start the interactive UI with an initial prompt', arg: 'value' },
  { long: 'worktree', short: 'w', description: 'run in a git worktree under XDG_STATE_HOME', arg: 'optional' },
  { long: 'worktree-ref', description: 'base ref for a newly created worktree', arg: 'value' },
  { long: 'allow-unsafe', description: 'auto-approve flagged flare actions' },
  { long: 'no-agents-md', description: 'skip repository AGENTS.md in the flare prompt' },
  { long: 'url', description: 'flare server endpoint', arg: 'value' },
  { long: 'flare-url', description: 'flare endpoint written by setup', arg: 'value' },
  { long: 'only', description: 'install only one setup profile', arg: 'only' },
  { long: 'force', description: 'replace an existing setup profile or force update' },
  { long: 'check', description: 'report whether an update is available' },
  { long: 'ref', description: 'update to a specific tag or branch', arg: 'value' },
  { long: 'repo', description: 'workspace directory or update repository URL', arg: 'value' },
  { long: 'add-dir', description: 'grant an extra writable directory', arg: 'dir', repeatable: true },
  { long: 'max-tokens', description: 'per-turn generation budget', arg: 'value' },
  { long: 'max-turns', description: 'cancel the turn after n assistant rounds', arg: 'value' },
  { long: 'tools', description: 'allow only these tools', arg: 'value', repeatable: true },
  { long: 'disallowed-tools', description: 'deny these tools', arg: 'value', repeatable: true },
  { long: 'prompt-file', description: 'read the prompt from a file', arg: 'file' },
  { long: 'image', description: 'attach an image file', arg: 'file', repeatable: true },
  { long: 'permission', description: 'permission preset applied before prompt 1', arg: 'permission' },
  { long: 'timeout', description: 'cancel the turn after a duration', arg: 'value' },
  { long: 'verbose', description: 'stream tool and reasoning progress' },
  { long: 'show-thinking', description: 'stream reasoning to stderr' },
  { long: 'print-session-id', description: 'write session_id to stderr in text mode' },
  { long: 'allow-denied', description: 'exit 0 even when an action was denied' },
  { long: 'output-format', description: 'stdout format for exec', arg: 'format' },
  { long: 'include-deltas', description: 'stream reasoning and text deltas in ndjson' },
  { long: 'output-json', description: 'native JSON object structured output' },
  { long: 'output-schema', description: 'native JSON Schema file or dash for stdin', arg: 'file' },
  { long: 'output-lark', description: 'native Lark grammar file', arg: 'file' },
  { long: 'help', description: 'show this help' },
  { long: 'version', short: 'V', description: 'print the version' },
]

/** Fixed value-choice lists used by the generated scripts and tests. */
export const COMPLETION_VALUES = {
  format: ['text', 'json', 'ndjson'],
  effort: ['low', 'medium', 'high', 'xhigh'],
  permission: ['read-only', 'workspace-write', 'danger-full-access'],
  only: ['dsh-tui', 'flare'],
  shell: [...COMPLETION_SHELLS],
} as const

/** Profile-name awk reader: prints `[profiles.<name>]` keys, never evaluates the file. */
const PROFILE_AWK = String.raw`BEGIN { q = sprintf("%c", 39) }
/^[[:space:]]*\[profiles\./ {
  line = $0
  sub(/^[[:space:]]*\[profiles\./, "", line)
  sub(/\][[:space:]]*(#.*)?$/, "", line)
  gsub(/^[[:space:]]+|[[:space:]]+$/, "", line)
  quoted = 0
  if (length(line) >= 2 && substr(line, 1, 1) == q && substr(line, length(line), 1) == q) {
    line = substr(line, 2, length(line) - 2)
    quoted = 1
  } else if (length(line) >= 2 && substr(line, 1, 1) == "\"" && substr(line, length(line), 1) == "\"") {
    line = substr(line, 2, length(line) - 2)
    quoted = 1
  }
  if (quoted) {
    if (line !~ /^[A-Za-z0-9._-]+$/) next
  } else if (line !~ /^[A-Za-z0-9_-]+$/) {
    next
  }
  if (length(line) > 0) print line
}`

function allFlagSpellings(flag: CompletionFlag): string[] {
  const names: string[] = []
  if (flag.short !== undefined) names.push(`-${flag.short}`)
  names.push(`--${flag.long}`)
  return names
}

function flagSpellings(): string[] {
  return COMPLETION_FLAGS.flatMap(allFlagSpellings)
}

function restoreShellExpansions(script: string): string {
  // Shell `${...}` expansions are written as `%%{...}` inside String.raw templates so
  // the generator's own `${...}` interpolations stay unambiguous.
  return script.split('%%{').join('${')
}

function requiredValueFlagNames(): string[] {
  return COMPLETION_FLAGS
    .filter(flag => flag.arg !== undefined && flag.arg !== 'optional')
    .flatMap(allFlagSpellings)
}

function optionalValueFlagNames(): string[] {
  return COMPLETION_FLAGS
    .filter(flag => flag.arg === 'optional' || flag.long === 'resume' || flag.long === 'fork')
    .flatMap(flag => allFlagSpellings(flag).filter(name => name.startsWith('--') || name === '-w'))
}

export function parseCompletionShell(raw: string | undefined): CompletionShell {
  const value = typeof raw === 'string' ? raw.trim().toLowerCase() : ''
  if (value.length === 0) {
    throw new CompletionsUsageError('completions needs a shell: dst completions <bash|zsh|fish>')
  }
  if (!(COMPLETION_SHELLS as readonly string[]).includes(value)) {
    throw new CompletionsUsageError(`unsupported shell ${JSON.stringify(raw)} (choose from: bash, zsh, fish)`)
  }
  return value as CompletionShell
}

function bashCompletionScript(): string {
  const commandWords = COMPLETION_SUBCOMMANDS.map(command => command.name).join(' ')
  const flagWords = flagSpellings().join(' ')
  const shellWords = COMPLETION_VALUES.shell.join(' ')
  const formatWords = COMPLETION_VALUES.format.join(' ')
  const effortWords = COMPLETION_VALUES.effort.join(' ')
  const permissionWords = COMPLETION_VALUES.permission.join(' ')
  const onlyWords = COMPLETION_VALUES.only.join(' ')
  const requiredValuePattern = requiredValueFlagNames().join('|')
  const optionalValuePattern = optionalValueFlagNames().join('|')
  return restoreShellExpansions(String.raw`# bash completion for dst and dsh-tui
# Generated by "dst completions bash".

_dst_profiles() {
  local config dsh_home dir name
  if [[ -n "%%{XDG_CONFIG_HOME:-}" ]]; then
    config="$XDG_CONFIG_HOME/dsh-tui/config.toml"
  else
    config="$HOME/.config/dsh-tui/config.toml"
  fi
  if [[ -n "%%{DSH_HOME:-}" ]]; then
    dsh_home="$DSH_HOME"
  else
    dsh_home="$HOME/.dsh"
  fi
  {
    printf '%s\n' dsh-tui flare
    if [[ -r "$config" ]]; then
      awk '${PROFILE_AWK}' "$config" 2>/dev/null
    fi
    if [[ -d "$dsh_home/profiles" ]]; then
      for dir in "$dsh_home/profiles"/*/; do
        [[ -d "$dir" ]] || continue
        name="$(basename "$dir")"
        [[ -n "$name" ]] && printf '%s\n' "$name"
      done
    fi
  } | awk '!seen[$0]++'
}

_dst_complete_profiles() {
  local need="$1" line
  COMPREPLY=()
  while IFS= read -r line; do
    [[ -n "$line" ]] || continue
    [[ "$line" == "$need"* ]] && COMPREPLY+=("$line")
  done < <(_dst_profiles)
}

_dst_complete_profile_prefix() {
  local prefix="$1" need="$2" line
  COMPREPLY=()
  while IFS= read -r line; do
    [[ -n "$line" ]] || continue
    [[ "$line" == "$need"* ]] && COMPREPLY+=("$prefix$line")
  done < <(_dst_profiles)
}

_dst_complete() {
  local cur prev word i subcommand positional skip_next next_word
  if declare -F _init_completion >/dev/null 2>&1; then
    _init_completion || return
  else
    cur="%%{COMP_WORDS[COMP_CWORD]}"
    prev="%%{COMP_WORDS[COMP_CWORD-1]}"
  fi

  case "$prev" in
    -p|--profile)
      _dst_complete_profiles "$cur"
      return
      ;;
    --output-format)
      COMPREPLY=($(compgen -W "${formatWords}" -- "$cur"))
      return
      ;;
    -e|--effort)
      COMPREPLY=($(compgen -W "${effortWords}" -- "$cur"))
      return
      ;;
    --permission)
      COMPREPLY=($(compgen -W "${permissionWords}" -- "$cur"))
      return
      ;;
    --only)
      COMPREPLY=($(compgen -W "${onlyWords}" -- "$cur"))
      return
      ;;
  esac

  case "$cur" in
    --profile=*)
      _dst_complete_profile_prefix "--profile=" "%%{cur#--profile=}"
      return
      ;;
    --output-format=*)
      COMPREPLY=($(compgen -W "${formatWords}" -P "--output-format=" -- "%%{cur#*=}"))
      return
      ;;
    --effort=*)
      COMPREPLY=($(compgen -W "${effortWords}" -P "--effort=" -- "%%{cur#*=}"))
      return
      ;;
    --permission=*)
      COMPREPLY=($(compgen -W "${permissionWords}" -P "--permission=" -- "%%{cur#*=}"))
      return
      ;;
    --only=*)
      COMPREPLY=($(compgen -W "${onlyWords}" -P "--only=" -- "%%{cur#*=}"))
      return
      ;;
  esac

  subcommand=""
  positional=0
  skip_next=0
  for ((i = 1; i < COMP_CWORD; i++)); do
    word="%%{COMP_WORDS[i]}"
    if [[ "$word" == "--" ]]; then
      break
    fi
    if [[ "$skip_next" == "1" ]]; then
      skip_next=0
      continue
    fi
    case "$word" in
      ${requiredValuePattern})
        skip_next=1
        continue
        ;;
      ${optionalValuePattern})
        if [[ $((i + 1)) -lt $COMP_CWORD ]]; then
          next_word="%%{COMP_WORDS[i+1]}"
          if [[ "$next_word" != -* ]]; then
            i=$((i + 1))
          fi
        fi
        continue
        ;;
      -*)
        continue
        ;;
    esac
    if [[ -z "$subcommand" ]]; then
      subcommand="$word"
    else
      positional=$((positional + 1))
    fi
  done

  if [[ -z "$subcommand" ]]; then
    if [[ "$cur" == -* ]]; then
      COMPREPLY=($(compgen -W "${flagWords}" -- "$cur"))
    else
      COMPREPLY=($(compgen -W "${commandWords}" -- "$cur"))
    fi
    return
  fi
  if [[ "$subcommand" == "completions" && "$positional" -eq 0 && "$cur" != -* ]]; then
    COMPREPLY=($(compgen -W "${shellWords}" -- "$cur"))
    return
  fi
  if [[ "$cur" == -* ]]; then
    COMPREPLY=($(compgen -W "${flagWords}" -- "$cur"))
    return
  fi
  COMPREPLY=()
}

if [[ -n "$BASH_VERSION" ]]; then
  complete -F _dst_complete -o default dst
  complete -F _dst_complete -o default dsh-tui
fi
`)
}

function zshArgSpec(arg: CompletionArgKind | undefined): string {
  switch (arg) {
    case 'profile': return ':profile:->profile'
    case 'format': return ':format:->output-format'
    case 'effort': return ':effort:->effort'
    case 'permission': return ':permission:->permission'
    case 'only': return ':profile:->only'
    case 'file': return ':file:_files'
    case 'dir': return ':directory:_directories'
    case 'value': return ':value:'
    case 'optional': return '::name:'
    case undefined: return ''
  }
}

function zshOptionSpec(flag: CompletionFlag): string {
  const long = `--${flag.long}`
  const short = flag.short === undefined ? undefined : `-${flag.short}`
  const description = flag.description.replace(/['[\]:]/g, '')
  const arg = zshArgSpec(flag.arg)
  if (short !== undefined) {
    return `'(${short} ${long})'{${short},${long}}'[${description}]${arg}'`
  }
  return `'${long}[${description}]${arg}'`
}

function zshCompletionScript(): string {
  const commandLines = COMPLETION_SUBCOMMANDS
    .map(command => `    '${command.name}:${command.description.replace(/[':]/g, '')}'`)
    .join('\n')
  const optionBlock = COMPLETION_FLAGS
    .map(flag => `    ${zshOptionSpec(flag)} \\`)
    .join('\n')
  const formatWords = COMPLETION_VALUES.format.join(' ')
  const effortWords = COMPLETION_VALUES.effort.join(' ')
  const permissionWords = COMPLETION_VALUES.permission.join(' ')
  const onlyWords = COMPLETION_VALUES.only.join(' ')
  const shellWords = COMPLETION_VALUES.shell.join(' ')
  return restoreShellExpansions(String.raw`#compdef dst dsh-tui
# zsh completion for dst and dsh-tui
# Generated by "dst completions zsh".

_dst_profiles() {
  local config dsh_home dir name
  if [[ -n "%%{XDG_CONFIG_HOME:-}" ]]; then
    config="$XDG_CONFIG_HOME/dsh-tui/config.toml"
  else
    config="$HOME/.config/dsh-tui/config.toml"
  fi
  if [[ -n "%%{DSH_HOME:-}" ]]; then
    dsh_home="$DSH_HOME"
  else
    dsh_home="$HOME/.dsh"
  fi
  {
    print -l -- dsh-tui flare
    if [[ -r "$config" ]]; then
      awk '${PROFILE_AWK}' "$config" 2>/dev/null
    fi
    if [[ -d "$dsh_home/profiles" ]]; then
      for dir in "$dsh_home/profiles"/*(N/); do
        name="$dir:t"
        [[ -n "$name" ]] && print -l -- "$name"
      done
    fi
  } | awk '!seen[$0]++'
}

_dst() {
  local curcontext="$curcontext" state line
  typeset -A opt_args
  local -a commands
  commands=(
${commandLines}
  )
  _arguments -C \
${optionBlock}
    '1: :->command' \
    '*::arg:->args'
  case "$state" in
    profile)
      local -a profiles
      profiles=(%%{(f)"$(_dst_profiles)"})
      _describe 'profile' profiles
      ;;
    output-format)
      _values 'output format' ${formatWords}
      ;;
    effort)
      _values 'effort' ${effortWords}
      ;;
    permission)
      _values 'permission' ${permissionWords}
      ;;
    only)
      _values 'setup profile' ${onlyWords}
      ;;
    command)
      _describe 'command' commands
      ;;
    args)
      case "$words[1]" in
        completions)
          _values 'shell' ${shellWords}
          ;;
        *)
          _files
          ;;
      esac
      ;;
  esac
}

if (( $+functions[compdef] )); then
  compdef _dst dst dsh-tui
fi
`)
}

function fishQuote(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/'/g, "\\'")
}

function fishFlagLine(command: string, flag: CompletionFlag): string {
  const parts = [`complete -c ${command}`]
  if (flag.short !== undefined) parts.push(`-s ${flag.short}`)
  parts.push(`-l ${flag.long}`)
  switch (flag.arg) {
    case 'profile':
      parts.push("-x -a '(__dst_profiles)'")
      break
    case 'format':
      parts.push(`-x -a '${COMPLETION_VALUES.format.join(' ')}'`)
      break
    case 'effort':
      parts.push(`-x -a '${COMPLETION_VALUES.effort.join(' ')}'`)
      break
    case 'permission':
      parts.push(`-x -a '${COMPLETION_VALUES.permission.join(' ')}'`)
      break
    case 'only':
      parts.push(`-x -a '${COMPLETION_VALUES.only.join(' ')}'`)
      break
    case 'file':
    case 'dir':
      parts.push('-r -F')
      break
    case 'value':
    case 'optional':
      parts.push('-x')
      break
    case undefined:
      break
  }
  parts.push(`-d '${fishQuote(flag.description)}'`)
  return parts.join(' ')
}

function fishCompletionScript(): string {
  const lines: string[] = [
    '# fish completion for dst and dsh-tui',
    '# Generated by "dst completions fish".',
    `# Flags: ${flagSpellings().join(' ')}`,
    '',
    'function __dst_raw_profiles',
    '    set -l config',
    '    if test -n "$XDG_CONFIG_HOME"',
    '        set config "$XDG_CONFIG_HOME/dsh-tui/config.toml"',
    '    else',
    '        set config "$HOME/.config/dsh-tui/config.toml"',
    '    end',
    '    set -l dsh_home',
    '    if test -n "$DSH_HOME"',
    '        set dsh_home "$DSH_HOME"',
    '    else',
    '        set dsh_home "$HOME/.dsh"',
    '    end',
    "    printf '%s\\n' dsh-tui flare",
    '    if test -r "$config"',
    `        awk '${PROFILE_AWK}' "$config" 2>/dev/null`,
    '    end',
    '    if test -d "$dsh_home/profiles"',
    '        for dir in "$dsh_home/profiles"/*/',
    '            test -d "$dir"; or continue',
    '            basename "$dir"',
    '        end',
    '    end',
    'end',
    '',
    'function __dst_profiles',
    "    __dst_raw_profiles | awk '!seen[$0]++'",
    'end',
    '',
  ]
  for (const command of ['dst', 'dsh-tui']) {
    lines.push(`complete -c ${command} -f`)
    for (const subcommand of COMPLETION_SUBCOMMANDS) {
      lines.push(
        `complete -c ${command} -n '__fish_use_subcommand' -a '${subcommand.name}' -d '${fishQuote(subcommand.description)}'`,
      )
    }
    lines.push(
      `complete -c ${command} -n '__fish_seen_subcommand_from completions' -a '${COMPLETION_VALUES.shell.join(' ')}' -d 'shell'`,
    )
    for (const flag of COMPLETION_FLAGS) {
      lines.push(fishFlagLine(command, flag))
    }
    lines.push('')
  }
  return lines.join('\n')
}

/** The completion script for one shell. */
export function completionScript(shell: CompletionShell): string {
  switch (shell) {
    case 'bash': return bashCompletionScript()
    case 'zsh': return zshCompletionScript()
    case 'fish': return fishCompletionScript()
  }
}

export interface CompletionRunOptions {
  shell?: string
  /** Test seam replacing `process.stdout.write`. */
  write?: (chunk: string) => void
}

/**
 * `dst completions <shell>`: print the completion script for `shell` and return 0.
 * Throws {@link CompletionsUsageError} for a missing or unsupported shell.
 */
export function runCompletions(options: CompletionRunOptions = {}): number {
  const shell = parseCompletionShell(options.shell)
  const script = completionScript(shell)
  if (options.write !== undefined) options.write(script)
  else process.stdout.write(script)
  return 0
}
