export type CommandKind = 'local' | 'native'

export interface CommandSpec {
  name: string
  about: string
  group: string
  kind: CommandKind
}

export const COMMAND_GROUPS: Array<{ group: string; commands: CommandSpec[] }> = [
  {
    group: 'Conversation',
    commands: [
      { name: '/copy', about: "copy the model's last reply", group: 'Conversation', kind: 'local' },
      { name: '/thinking', about: "show or hide the model's reasoning", group: 'Conversation', kind: 'local' },
    ],
  },
  {
    group: 'Session',
    commands: [
      { name: '/new', about: 'start a new session in this directory', group: 'Session', kind: 'local' },
      { name: '/status', about: 'profile, route, session and diagnostics', group: 'Session', kind: 'local' },
      { name: '/quit', about: 'leave (Ctrl+D also works)', group: 'Session', kind: 'local' },
    ],
  },
  {
    group: 'Model',
    commands: [
      { name: '/model', about: 'switch the model', group: 'Model', kind: 'local' },
      { name: '/effort', about: 'reasoning effort for the current model', group: 'Model', kind: 'local' },
    ],
  },
  {
    group: 'Setup',
    commands: [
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
}

export const NATIVE_COMMANDS = new Set(COMMANDS.filter(command => command.kind === 'native').map(command => command.name))

export interface ParsedSlash {
  name: string
  args: string
}

/** Parse a leading /command. Returns undefined for ordinary text. */
export function parseSlash(text: string): ParsedSlash | undefined {
  const match = /^\/([A-Za-z0-9_-]+)(?:\s+([\s\S]*))?$/.exec(text.trim())
  if (match === null) return undefined
  return { name: `/${(match[1] ?? '').toLowerCase()}`, args: (match[2] ?? '').trim() }
}

/** Resolve aliases; returns undefined for commands we do not know. */
export function resolveCommand(name: string): CommandSpec | undefined {
  const resolved = ALIASES[name] ?? name
  return COMMANDS.find(command => command.name === resolved)
}

/** Commands shown while the input is an unfinished /command token. */
export function menuMatches(input: string): CommandSpec[] {
  if (!input.startsWith('/') || /\s/.test(input)) return []
  const prefix = input.toLowerCase()
  return COMMANDS.filter(command => command.name.startsWith(prefix))
}

export function isNativeCommand(name: string): boolean {
  return NATIVE_COMMANDS.has(ALIASES[name] ?? name)
}

export const KEY_HELP: Array<[string, string]> = [
  ['Enter', 'send'],
  ['Ctrl+J / Esc+Enter', 'newline'],
  ['Ctrl+C', 'cancel the turn, or quit when idle and empty'],
  ['Ctrl+D', 'quit'],
  ['Up / Down', 'command menu, then input history'],
  ['Tab', 'complete the selected command'],
  ['Left / Right / Home / End', 'move the cursor'],
  ['Ctrl+O', 'expand the last tool result'],
  ['Ctrl+L', 'redraw'],
  ['?', 'help when the input is empty'],
]
