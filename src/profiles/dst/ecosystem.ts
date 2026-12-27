/**
 * DST ecosystem visibility commands: `/skills [filter]` and `/mcp`.
 *
 * Both are thin, capability-gated clients of the bridge's read-only `dst/skills` and
 * `dst/mcp` verbs. They render compact info cards through the core's transcript
 * (`ProfileController.addInfo`), never touch files or MCP connections, and stay hidden
 * from menus/help unless the bridge advertises the matching verb.
 */
import type { ContextMcpServer, ContextSkill } from '../../core/context.js'
import type { Span } from '../../ui/text.js'
import type { ProfileController, ProfileNotificationHost } from '../types.js'
import { dstState } from './state.js'

const UNSAFE_DISPLAY = /[\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g
const MAX_SKILL_ROWS = 60
const MAX_MCP_ROWS = 30
const MAX_TOOL_NAMES_SHOWN = 12

function oneLine(value: unknown, max: number): string {
  const text = String(value ?? '').replace(UNSAFE_DISPLAY, ' ').replace(/\s+/g, ' ').trim()
  if (text.length <= max) return text
  return `${text.slice(0, Math.max(0, max - 1)).trimEnd()}…`
}

function count(value: unknown): number {
  const number = Number(value)
  return Number.isFinite(number) && number >= 0 ? Math.trunc(number) : 0
}

function errorMessage(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error ?? '')
  return oneLine(text, 200) || 'unknown error'
}

/** Keep only valid, bounded skill summaries from an untrusted bridge reply. */
export function normalizeSkillList(raw: unknown): ContextSkill[] {
  if (!Array.isArray(raw)) return []
  const skills: ContextSkill[] = []
  for (const entry of raw) {
    if (skills.length >= 200 || entry === null || typeof entry !== 'object') continue
    const name = oneLine((entry as Record<string, unknown>).name, 80)
    if (name.length === 0) continue
    const description = oneLine((entry as Record<string, unknown>).description, 200)
    const source = oneLine((entry as Record<string, unknown>).source, 64)
    const rawInvocation = (entry as Record<string, unknown>).invocation
    const userInvocable = rawInvocation !== null && typeof rawInvocation === 'object'
      && typeof (rawInvocation as Record<string, unknown>).userInvocable === 'boolean'
      ? (rawInvocation as { userInvocable: boolean }).userInvocable
      : typeof (entry as Record<string, unknown>).userInvocable === 'boolean'
        ? (entry as Record<string, unknown>).userInvocable as boolean
        : undefined
    skills.push({
      name,
      ...(description.length > 0 ? { description } : {}),
      ...(source.length > 0 ? { source } : {}),
      ...(userInvocable === undefined ? {} : { userInvocable }),
    })
  }
  return skills
}

/**
 * Background-load the current session's user-invocable skill catalog through
 * `dst/skills`, once per session. Failures are silent (the menu simply stays static),
 * and a reply for a session the user has already left is discarded.
 */
export async function ensureDstSkillsLoaded(host: ProfileNotificationHost): Promise<void> {
  const snapshot = host.state
  if (!snapshot.bridgeMethods.includes('dst/skills')) return
  const sessionId = snapshot.sessionId
  const current = dstState(snapshot)
  if (current.skillsSessionId === sessionId) return
  // Mark the attempt synchronously so a concurrent readiness hook cannot duplicate the
  // request; clear the old session's cached commands at the same time.
  host.set({ profileState: { ...current, userSkills: [], skillsSessionId: sessionId } })
  let result: { skills?: unknown }
  try {
    result = await host.request('dst/skills', { sessionId }) as { skills?: unknown }
  } catch {
    return
  }
  const live = host.state
  if (live.sessionId !== sessionId) return
  const latest = dstState(live)
  if (latest.skillsSessionId !== sessionId) return
  const userSkills = normalizeSkillList(result?.skills).filter(skill => skill.userInvocable !== false)
  host.set({ profileState: { ...latest, userSkills, skillsSessionId: sessionId } })
}

/** Keep only valid, bounded MCP server rows from an untrusted bridge reply. */
export function normalizeMcpServers(raw: unknown): ContextMcpServer[] {
  if (!Array.isArray(raw)) return []
  const servers: ContextMcpServer[] = []
  for (const entry of raw) {
    if (servers.length >= 100 || entry === null || typeof entry !== 'object') continue
    const record = entry as Record<string, unknown>
    const name = oneLine(record.name, 80)
    if (name.length === 0) continue
    const status = oneLine(record.status, 40)
    const transport = oneLine(record.transport, 32)
    const error = oneLine(record.error, 240)
    const tools = Array.isArray(record.tools)
      ? record.tools
        .map(tool => oneLine(tool, 80))
        .filter(tool => tool.length > 0)
        .slice(0, 20)
      : []
    servers.push({
      name,
      ...(status.length > 0 ? { status } : {}),
      ...(transport.length > 0 ? { transport } : {}),
      toolCount: count(record.toolCount),
      ...(tools.length > 0 ? { tools } : {}),
      ...(error.length > 0 ? { error } : {}),
    })
  }
  return servers
}

/** Substring filter across a skill's name, description and source. */
export function filterSkills(skills: readonly ContextSkill[], filter: string): ContextSkill[] {
  const needle = filter.trim().toLowerCase()
  if (needle.length === 0) return [...skills]
  return skills.filter(skill => [skill.name, skill.description, skill.source]
    .some(field => typeof field === 'string' && field.toLowerCase().includes(needle)))
}

/** The crisp `/skills` card rows: a count header, then name/source and description per skill. */
export function skillsCardLines(
  skills: readonly ContextSkill[],
  options: { filter?: string; total?: number } = {},
): Span[][] {
  const filter = oneLine(options.filter, 40)
  const total = options.total === undefined ? undefined : count(options.total)
  const suffix = total !== undefined && total > skills.length ? ` of ${total}` : ''
  const rows: Span[][] = [[
    { text: `Skills (${skills.length}${suffix}${filter.length > 0 ? ` · ${filter}` : ''})`, color: 'accent', bold: true },
  ]]
  const shown = skills.slice(0, MAX_SKILL_ROWS)
  for (const skill of shown) {
    const source = oneLine(skill.source, 64)
    rows.push([
      { text: '  • ' },
      { text: oneLine(skill.name, 80), bold: true },
      ...(source.length > 0 ? [{ text: ` · ${source}`, dim: true }] : []),
    ])
    const description = oneLine(skill.description, 200)
    if (description.length > 0) rows.push([{ text: '      ' }, { text: description, dim: true }])
  }
  if (skills.length > shown.length) {
    rows.push([{ text: `  … +${skills.length - shown.length} more`, dim: true }])
  }
  return rows
}

function statusColor(status: string | undefined): string {
  if (status === 'connected') return 'ok'
  if (status === 'failed' || status === 'closed') return 'err'
  if (status === 'connecting' || status === 'reconnecting'
    || status === 'waiting-credentials' || status === 'waiting-authorization') return 'warn'
  return 'dim'
}

/** The crisp `/mcp` card rows: name, status, tool count, transport, bounded tools and error. */
export function mcpCardLines(servers: readonly ContextMcpServer[]): Span[][] {
  const rows: Span[][] = [[
    { text: `MCP servers (${servers.length})`, color: 'accent', bold: true },
  ]]
  const shownServers = servers.slice(0, MAX_MCP_ROWS)
  for (const server of shownServers) {
    const status = oneLine(server.status, 40)
    const transport = oneLine(server.transport, 32)
    const toolCount = count(server.toolCount)
    const head: Span[] = [
      { text: '  • ' },
      { text: oneLine(server.name, 80), bold: true },
    ]
    if (status.length > 0) head.push({ text: ` · ${status}`, color: statusColor(status) })
    head.push({ text: ` · ${toolCount} tool${toolCount === 1 ? '' : 's'}` })
    if (transport.length > 0) head.push({ text: ` · ${transport}`, dim: true })
    rows.push(head)
    if (Array.isArray(server.tools) && server.tools.length > 0) {
      const names = server.tools.map(tool => oneLine(tool, 80)).filter(tool => tool.length > 0)
      const shown = names.slice(0, MAX_TOOL_NAMES_SHOWN)
      const hidden = names.length - shown.length
      rows.push([
        { text: '      tools: ', dim: true },
        { text: `${shown.join(', ')}${hidden > 0 ? ` · +${hidden} more` : ''}`, dim: true },
      ])
    }
    if (typeof server.error === 'string' && server.error.length > 0) {
      rows.push([{ text: '      error: ', dim: true }, { text: oneLine(server.error, 240), color: 'err' }])
    }
  }
  if (servers.length > shownServers.length) {
    rows.push([{ text: `  … +${servers.length - shownServers.length} more`, dim: true }])
  }
  return rows
}

/** `/skills [filter]` — request the loaded skill summaries and render the card. */
export async function showDstSkills(controller: ProfileController, rawFilter: string): Promise<void> {
  const snapshot = controller.getSnapshot()
  const host = controller.profileHost
  if (!snapshot.bridgeMethods.includes('dst/skills')) {
    host.addNotice('skills need the dsh-tui bridge with a mounted skills service in this profile', 'warn')
    return
  }
  const sessionId = snapshot.sessionId
  let result: { skills?: unknown }
  try {
    result = await host.request('dst/skills', { sessionId }) as { skills?: unknown }
  } catch (error) {
    if (controller.getSnapshot().sessionId !== sessionId) return
    host.addNotice(`skills failed: ${errorMessage(error)}`, 'err')
    return
  }
  if (controller.getSnapshot().sessionId !== sessionId) return
  const skills = normalizeSkillList(result?.skills)
  if (skills.length === 0) {
    controller.addInfo([[{ text: 'No skills loaded', dim: true }]])
    return
  }
  const filter = rawFilter.trim()
  const matched = filterSkills(skills, filter)
  if (matched.length === 0) {
    controller.addInfo([[{ text: `No skills match "${oneLine(filter, 40)}"`, dim: true }]])
    return
  }
  controller.addInfo(skillsCardLines(matched, { filter, total: skills.length }))
}

/** `/mcp` — request the configured MCP server summaries and render the card. */
export async function showDstMcp(controller: ProfileController): Promise<void> {
  const snapshot = controller.getSnapshot()
  const host = controller.profileHost
  if (!snapshot.bridgeMethods.includes('dst/mcp')) {
    host.addNotice('mcp needs the dsh-tui bridge with a mounted mcpManager or mcpResources service in this profile', 'warn')
    return
  }
  const sessionId = snapshot.sessionId
  let result: { servers?: unknown }
  try {
    result = await host.request('dst/mcp', { sessionId }) as { servers?: unknown }
  } catch (error) {
    if (controller.getSnapshot().sessionId !== sessionId) return
    host.addNotice(`mcp failed: ${errorMessage(error)}`, 'err')
    return
  }
  if (controller.getSnapshot().sessionId !== sessionId) return
  const servers = normalizeMcpServers(result?.servers)
  if (servers.length === 0) {
    controller.addInfo([[{ text: 'No MCP servers configured', dim: true }]])
    return
  }
  controller.addInfo(mcpCardLines(servers))
}
