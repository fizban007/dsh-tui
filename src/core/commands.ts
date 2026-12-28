import { BRIDGE_METHODS } from './bridge-contract.js'

export type CommandKind = 'local' | 'native'

export interface CommandSpec {
  name: string
  about: string
  group: string
  kind: CommandKind
  /**
   * Optional bridge capability (or any-of list of capabilities) a local command needs
   * (e.g. an advertised extension verb). Hidden from the menu and `/help` when the
   * profile's `bridgeMethods` are known and omit every listed verb; `undefined`
   * capabilities mean unknown, so nothing is hidden.
   */
  requires?: string | readonly string[]
}

export const COMMAND_GROUPS: Array<{ group: string; commands: CommandSpec[] }> = [
  {
    group: 'Conversation',
    commands: [
      { name: '/copy', about: "copy the model's last reply (/copy 2: the one before it; /copy code: a code block in it)", group: 'Conversation', kind: 'local' },
      { name: '/thinking', about: "show the model's reasoning summaries (full) or leave them out", group: 'Conversation', kind: 'local' },
    ],
  },
  {
    group: 'Session',
    commands: [
      { name: '/new', about: 'start a new session in this directory', group: 'Session', kind: 'local' },
      { name: '/resume', about: 'resume an earlier session in this directory (opens the picker)', group: 'Session', kind: 'local' },
      { name: '/sessions', about: 'search and switch sessions in this directory (type to filter)', group: 'Session', kind: 'local' },
      { name: '/delete', about: 'delete a stored session (/delete <id-or-title>; opens a picker with no argument)', group: 'Session', kind: 'local', requires: BRIDGE_METHODS.sessionDelete },
      { name: '/fork', about: 'fork this session into a new one at the current point (/fork [name])', group: 'Session', kind: 'local' },
      { name: '/rename', about: 'rename this session (/rename <new title>)', group: 'Session', kind: 'local', requires: BRIDGE_METHODS.sessionRename },
      { name: '/rewind', about: 'go back to before an earlier turn: conversation and working tree (/rewind [n]; /rewind 0 restores the latest checkpoint)', group: 'Session', kind: 'local' },
      { name: '/diff', about: 'view uncommitted git changes (staged and unstaged) in a scrollable overlay', group: 'Session', kind: 'local' },
      { name: '/status', about: 'model, credentials, context and cost of this session', group: 'Session', kind: 'local' },
      { name: '/context', about: 'loaded context: model, window, tokens, messages, tools, instructions, skills and MCP', group: 'Session', kind: 'local' },
      { name: '/export', about: 'export this conversation to Markdown (/export [path])', group: 'Session', kind: 'local' },
      { name: '/cwd', about: 'show or change the working directory (/cwd <path>)', group: 'Session', kind: 'local' },
      { name: '/preset', about: 'agent preset for this session (tools and prompt; fixed after the first turn)', group: 'Session', kind: 'local' },
      { name: '/quit', about: 'leave (Ctrl-D also works)', group: 'Session', kind: 'local' },
    ],
  },
  {
    group: 'Model',
    commands: [
      { name: '/model', about: 'switch the model', group: 'Model', kind: 'local' },
      { name: '/effort', about: 'reasoning effort, among those the model takes', group: 'Model', kind: 'local' },
    ],
  },
  {
    group: 'Setup',
    commands: [
      { name: '/mouse', about: 'turn mouse capture off (the terminal selects) or back on (wheel scrolls, drag copies)', group: 'Setup', kind: 'local' },
      { name: '/timestamps', about: 'show or hide local HH:MM timestamps on user turns (/timestamps [on|off])', group: 'Setup', kind: 'local' },
      { name: '/theme', about: 'theme picker: auto, the curated palettes and custom config.toml themes; previews live (/theme [name])', group: 'Setup', kind: 'local' },
      { name: '/config', about: 'preferences: theme, layout (turn rail, timeline rail, banner, density, footer), reasoning summaries, tool output, mouse capture, notifications and timestamps', group: 'Setup', kind: 'local' },
      { name: '/plugins', about: 'view and toggle plugins and bundles (live on dsh-tui; restart to apply on flare)', group: 'Setup', kind: 'local', requires: BRIDGE_METHODS.pluginsList },
      { name: '/diag', about: 'version, profile, overlay and child stderr diagnostics', group: 'Setup', kind: 'local' },
      { name: '/doctor', about: 'check local runtime, dsh, git, clipboard and TTY', group: 'Setup', kind: 'local' },
      { name: '/help', about: 'commands and keys', group: 'Setup', kind: 'local' },
    ],
  },
  {
    group: 'dsh',
    commands: [
      { name: '/compact', about: 'compact the conversation', group: 'dsh', kind: 'native' },
      { name: '/permission', about: 'permission preset for this session', group: 'dsh', kind: 'native' },
      { name: '/plan', about: 'plan mode: /plan [off|message]', group: 'dsh', kind: 'native' },
      { name: '/goal', about: 'goal: /goal [objective|clear|pause|resume]', group: 'dsh', kind: 'native' },
    ],
  },
]

export const COMMANDS: CommandSpec[] = COMMAND_GROUPS.flatMap(group => group.commands)

export const ALIASES: Record<string, string> = {
  '/exit': '/quit',
  '/clear': '/new',
  '/cd': '/cwd',
  '/branch': '/fork',
  // The Chinese command tokens dsh itself accepts (`@deepseek-ai/dsh-commands` builtin
  // aliases). A CJK spelling has to parse as a command and resolve to the same canonical
  // slash, so the profile's native rows and the per-command rules apply to it too.
  '/压缩': '/compact',
  '/权限': '/permission',
  '/计划': '/plan',
  '/目标': '/goal',
  '/导出': '/export',
}

export const NATIVE_COMMANDS = new Set(COMMANDS.filter(command => command.kind === 'native').map(command => command.name))

export interface ParsedSlash {
  name: string
  args: string
}

/**
 * Parse a leading /command. Returns undefined for ordinary text.
 *
 * The name accepts the ASCII command spelling dsh uses (`/permission`, `/compact`) and the
 * CJK command tokens dsh also accepts (`/权限`, `/压缩`, `/计划`, `/目标`, `/导出`); the
 * latter are mapped to their canonical slash through {@link ALIASES}. ASCII is folded to
 * lower case so `/Permission` parses as `/permission`.
 */
export function parseSlash(text: string): ParsedSlash | undefined {
  const match = /^\/([A-Za-z0-9_\-\u3400-\u4dbf\u4e00-\u9fff]+)(?:\s+([\s\S]*))?$/.exec(text.trim())
  if (match === null) return undefined
  return { name: `/${(match[1] ?? '').toLowerCase()}`, args: (match[2] ?? '').trim() }
}

/**
 * Every command this profile can know: the core list plus the profile's own commands
 * (`ProfileExtension.commands`), in that order.
 */
export function allCommands(extraCommands?: readonly CommandSpec[]): CommandSpec[] {
  if (extraCommands === undefined || extraCommands.length === 0) return [...COMMANDS]
  return [...COMMANDS, ...extraCommands]
}

/**
 * Merge a profile's static commands with its dynamic commands (for example commands
 * discovered from the attached backend during the session) for menus and `/help`.
 *
 * Built-in commands, aliases and native commands the profile can serve always win a
 * name collision; a static profile command also wins over a dynamic one with the same
 * name. The result keeps the static commands first, then the remaining dynamic ones.
 */
export function mergeProfileCommands(
  staticCommands: readonly CommandSpec[] | undefined,
  dynamicCommands: readonly CommandSpec[] | undefined,
  available?: ReadonlySet<string>,
): CommandSpec[] {
  const reserved = new Set<string>()
  for (const command of COMMANDS) reserved.add(command.name)
  for (const alias of Object.keys(ALIASES)) reserved.add(alias)
  if (available !== undefined) for (const name of available) reserved.add(name)
  const merged: CommandSpec[] = []
  for (const command of [...(staticCommands ?? []), ...(dynamicCommands ?? [])]) {
    if (reserved.has(command.name)) continue
    reserved.add(command.name)
    merged.push(command)
  }
  return merged
}

/**
 * The command groups for `/help`: the core groups with a profile's own commands
 * appended to the group they name (an unknown group is added at the end).
 */
export function commandGroups(extraCommands?: readonly CommandSpec[]): Array<{ group: string; commands: CommandSpec[] }> {
  const groups = COMMAND_GROUPS.map(entry => ({ group: entry.group, commands: [...entry.commands] }))
  if (extraCommands === undefined || extraCommands.length === 0) return groups
  for (const command of extraCommands) {
    const existing = groups.find(entry => entry.group === command.group)
    if (existing !== undefined) existing.commands.push(command)
    else groups.push({ group: command.group, commands: [command] })
  }
  return groups
}

/** Resolve aliases; returns undefined for commands we do not know. */
export function resolveCommand(name: string, extraCommands?: readonly CommandSpec[]): CommandSpec | undefined {
  const resolved = ALIASES[name] ?? name
  return allCommands(extraCommands).find(command => command.name === resolved)
}

/**
 * Whether a command is usable on this profile.
 *
 * Local commands always are — except the capability-gated ones: a command carrying
 * `requires` (and the legacy `/preset` row) needs the bridge to advertise that verb, so
 * a profile without the backing service never offers a command that could only fail.
 * Native commands need their profile row (`available` undefined means the profile rows
 * are unknown, so nothing is hidden); `capabilities` undefined likewise means
 * "unknown, do not filter".
 */
export function commandAvailable(
  command: CommandSpec,
  available?: ReadonlySet<string>,
  capabilities?: readonly string[],
): boolean {
  if (command.requires !== undefined) {
    if (capabilities === undefined) return true
    const required = typeof command.requires === 'string' ? [command.requires] : command.requires
    return required.some(verb => capabilities.includes(verb))
  }
  if (command.kind === 'native') return available === undefined || available.has(command.name)
  if (command.name === '/preset') return capabilities === undefined || capabilities.includes(BRIDGE_METHODS.presetList)
  return true
}

/** The commands the user can actually reach on this profile. */
export function shownCommands(
  available?: ReadonlySet<string>,
  extraCommands?: readonly CommandSpec[],
  capabilities?: readonly string[],
): CommandSpec[] {
  return allCommands(extraCommands).filter(command => commandAvailable(command, available, capabilities))
}

/** Commands shown while the input is an unfinished /command token (FreeHand: starts-with, then inside matches). */
export function menuMatches(
  input: string,
  available?: ReadonlySet<string>,
  extraCommands?: readonly CommandSpec[],
  capabilities?: readonly string[],
): CommandSpec[] {
  if (!input.startsWith('/') || /\s/.test(input)) return []
  const prefix = input.toLowerCase()
  const candidates = shownCommands(available, extraCommands, capabilities)
  const starts = candidates.filter(command => command.name.startsWith(prefix))
  const inside = prefix.length > 1
    ? candidates.filter(command => command.name.slice(1).includes(prefix.slice(1)) && !starts.includes(command))
    : []
  return [...starts, ...inside]
}

export function isNativeCommand(name: string): boolean {
  return NATIVE_COMMANDS.has(ALIASES[name] ?? name)
}
