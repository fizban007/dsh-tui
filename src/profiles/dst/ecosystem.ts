/**
 * DST ecosystem visibility and control commands: `/skills [filter]`, `/mcp`,
 * `/jobs [kill <id>]` and `/subagents [<#|id|path>|cancel [#|id|path]]`.
 *
 * They are thin, capability-gated clients of the bridge's `dst/skills`, `dst/mcp`,
 * `dst/jobs`/`dst/job-kill` and `dst/subagent-cancel` verbs. Every card is compact and
 * bounded through the core's transcript (`ProfileController.addInfo`); the commands
 * never touch files or MCP connections and stay hidden from menus/help unless the
 * bridge advertises the matching verb.
 */
import { BRIDGE_METHODS } from '../../core/bridge-contract.js'
import type { ContextMcpServer, ContextSkill } from '../../core/context.js'
import { environmentSecretValues, redactSecrets } from '../../core/redact.js'
import type { Span } from '../../ui/text.js'
import type { ProfileController, ProfileNotificationHost } from '../types.js'
import {
  dstState, dstSubagentTarget, mergeDstSubagentSnapshot, normalizeDstSubagentSnapshot, orderDstSubagents,
  type DstSubagentCapacity, type DstSubagentDiagnostic, type DstSubagentProgress, type DstSubagentRow,
  type DstSubagentSnapshot,
} from './state.js'
import {
  fetchDstSubagentTranscript, openDstSubagentsOverlay, transcriptCardLines,
} from './subagents-view.js'

const OSC_SEQUENCE = /(?:\u001B\]|\u009D)(?:(?!\u0007|\u001B\\)[\s\S])*(?:\u0007|\u001B\\|$)/gu
const CSI_SEQUENCE = /(?:\u001B\[|\u009B)[0-?]*[ -/]*[@-~]/gu
const ESC_SEQUENCE = /\u001B[@-_]/gu
const UNSAFE_DISPLAY = /[\u0000-\u001f\u007f-\u009f\u200b\u200e\u200f\u202a-\u202e\u2060-\u2064\u2066-\u206f\ufeff]/g
const MAX_SKILL_ROWS = 60
const MAX_MCP_ROWS = 30
const MAX_TOOL_NAMES_SHOWN = 12
const MAX_JOB_ROWS = 20
const MAX_SUBAGENT_ROWS = 12

function oneLine(value: unknown, max: number): string {
  const text = String(value ?? '')
    .replace(OSC_SEQUENCE, ' ')
    .replace(CSI_SEQUENCE, ' ')
    .replace(ESC_SEQUENCE, ' ')
    .replace(UNSAFE_DISPLAY, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  if (text.length <= max) return text
  return `${text.slice(0, Math.max(0, max - 1)).trimEnd()}…`
}

function count(value: unknown): number {
  const number = Number(value)
  return Number.isFinite(number) && number >= 0 ? Math.trunc(number) : 0
}

function errorMessage(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error ?? '')
  return oneLine(redactSecrets(text, environmentSecretValues(process.env)), 200) || 'unknown error'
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

// ---- background jobs ---------------------------------------------------------------------------------------------- //

/** One bounded background-job row parsed from the bridge's untrusted `dst/jobs` reply. */
export interface DstJobRow {
  id: string
  status: string
  description?: string
  command?: string
  attached?: boolean
  startedAt?: number
  exitCode?: number
}

function jobIsActive(status: string): boolean {
  return status === 'running' || status === 'stopping'
}

function formatCardDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return ''
  if (ms < 1000) return `${Math.round(ms)}ms`
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`
  const minutes = Math.floor(ms / 60_000)
  const seconds = Math.floor((ms % 60_000) / 1000)
  return `${minutes}m${String(seconds).padStart(2, '0')}s`
}

function cardElapsed(now: number | undefined, startedAt: number | undefined): number | undefined {
  if (now === undefined || startedAt === undefined) return undefined
  if (!Number.isFinite(now) || !Number.isFinite(startedAt) || startedAt <= 0) return undefined
  const elapsed = now - startedAt
  return elapsed >= 0 ? elapsed : undefined
}

function shortDisplayId(id: string, length = 8): string {
  return id.length > length ? id.slice(0, length) : id
}

function orderJobRows(jobs: readonly DstJobRow[]): DstJobRow[] {
  return jobs
    .map((job, index) => ({ job, index }))
    .sort((left, right) => {
      const leftActive = jobIsActive(left.job.status)
      const rightActive = jobIsActive(right.job.status)
      if (leftActive !== rightActive) return leftActive ? -1 : 1
      const leftStarted = left.job.startedAt
      const rightStarted = right.job.startedAt
      if (leftStarted !== rightStarted) {
        if (leftStarted === undefined) return 1
        if (rightStarted === undefined) return -1
        return leftActive ? leftStarted - rightStarted : rightStarted - leftStarted
      }
      return left.index - right.index
    })
    .map(entry => entry.job)
}

/** Keep only valid, bounded job summaries from an untrusted bridge reply. */
export function normalizeJobList(raw: unknown): DstJobRow[] {
  if (!Array.isArray(raw)) return []
  const jobs: DstJobRow[] = []
  for (const entry of raw) {
    if (jobs.length >= 200 || entry === null || typeof entry !== 'object') continue
    const record = entry as Record<string, unknown>
    const id = oneLine(record.id, 120)
    if (id.length === 0) continue
    const status = oneLine(record.status, 24) || 'unknown'
    const description = oneLine(record.description, 160)
    const command = oneLine(record.command ?? record.label, 240)
    const startedAt = typeof record.startedAt === 'number' && Number.isFinite(record.startedAt) && record.startedAt >= 0
      ? Math.trunc(record.startedAt)
      : undefined
    const exitCode = typeof record.exitCode === 'number' && Number.isFinite(record.exitCode)
      ? Math.trunc(record.exitCode)
      : undefined
    jobs.push({
      id,
      status,
      ...(description.length === 0 ? {} : { description }),
      ...(command.length === 0 ? {} : { command }),
      ...(record.attached === true ? { attached: true } : {}),
      ...(startedAt === undefined ? {} : { startedAt }),
      ...(exitCode === undefined ? {} : { exitCode }),
    })
  }
  return orderJobRows(jobs)
}

function jobStatusColor(status: string): string {
  if (status === 'running') return 'accent'
  if (status === 'stopping' || status === 'killed') return 'warn'
  if (status === 'completed') return 'ok'
  if (status === 'failed') return 'err'
  return 'dim'
}

/**
 * The crisp `/jobs` card: running/stopping jobs first (id, status, elapsed and attached
 * tags, description and command), then recent finished jobs, bounded to 20 rows with an
 * overflow row. Empty lists render the dim `No background jobs.` row; a running job adds
 * the `/jobs kill <id>` hint only when the bridge advertises the kill verb.
 */
export function jobsCardLines(
  jobs: readonly DstJobRow[],
  options: { canKill?: boolean; now?: number } = {},
): Span[][] {
  const ordered = orderJobRows(jobs)
  if (ordered.length === 0) return [[{ text: 'No background jobs.', dim: true }]]
  const running = ordered.filter(job => jobIsActive(job.status)).length
  const finished = ordered.length - running
  const counts: string[] = []
  if (running > 0) counts.push(`${running} running`)
  if (finished > 0) counts.push(`${finished} recent`)
  const rows: Span[][] = [[
    { text: `Jobs (${counts.join(' · ')})`, color: 'accent', bold: true },
  ]]
  const shown = ordered.slice(0, MAX_JOB_ROWS)
  for (const job of shown) {
    const status = oneLine(job.status, 24) || 'unknown'
    const head: Span[] = [
      { text: '  • ' },
      { text: oneLine(job.id, 120), bold: true },
      { text: ` · ${status}`, color: jobStatusColor(status) },
    ]
    if (jobIsActive(status)) {
      const elapsed = cardElapsed(options.now, job.startedAt)
      if (elapsed !== undefined) head.push({ text: ` · ${formatCardDuration(elapsed)}`, dim: true })
    }
    if (job.attached === true) head.push({ text: ' · attached', dim: true })
    if (!jobIsActive(status) && job.exitCode !== undefined) {
      head.push({ text: ` · exit ${job.exitCode}`, dim: true })
    }
    rows.push(head)
    const description = oneLine(job.description, 160)
    if (description.length > 0) rows.push([{ text: '      ' }, { text: description, dim: true }])
    const command = oneLine(job.command, 240)
    if (command.length > 0) rows.push([{ text: '      $ ', dim: true }, { text: command, dim: true }])
  }
  if (ordered.length > shown.length) {
    rows.push([{ text: `  … +${ordered.length - shown.length} more`, dim: true }])
  }
  if (running > 0 && options.canKill === true) {
    rows.push([{ text: '  /jobs kill <id>', dim: true }])
  }
  return rows
}

type JobReference =
  | { kind: 'job'; job: DstJobRow }
  | { kind: 'ambiguous' }
  | { kind: 'none' }

function resolveJobReference(jobs: readonly DstJobRow[], raw: string): JobReference {
  const exact = jobs.filter(job => job.id === raw)
  if (exact.length === 1) return { kind: 'job', job: exact[0]! }
  if (exact.length > 1) return { kind: 'ambiguous' }
  const lower = raw.toLowerCase()
  const insensitive = jobs.filter(job => job.id.toLowerCase() === lower)
  if (insensitive.length === 1) return { kind: 'job', job: insensitive[0]! }
  if (insensitive.length > 1) return { kind: 'ambiguous' }
  const prefixed = jobs.filter(job => job.id.toLowerCase().startsWith(lower))
  if (prefixed.length === 1) return { kind: 'job', job: prefixed[0]! }
  return prefixed.length > 1 ? { kind: 'ambiguous' } : { kind: 'none' }
}

async function listDstJobsCommand(controller: ProfileController): Promise<void> {
  const snapshot = controller.getSnapshot()
  const host = controller.profileHost
  if (!snapshot.bridgeMethods.includes(BRIDGE_METHODS.dstJobs)) {
    host.addNotice('jobs need the dsh-tui bridge with a mounted jobs service in this profile', 'warn')
    return
  }
  const sessionId = snapshot.sessionId
  let result: { jobs?: unknown }
  try {
    result = await host.request(BRIDGE_METHODS.dstJobs, { sessionId }) as { jobs?: unknown }
  } catch (error) {
    if (controller.getSnapshot().sessionId !== sessionId) return
    host.addNotice(`jobs failed: ${errorMessage(error)}`, 'err')
    return
  }
  if (controller.getSnapshot().sessionId !== sessionId) return
  const jobs = normalizeJobList(result?.jobs)
  const canKill = controller.getSnapshot().bridgeMethods.includes(BRIDGE_METHODS.dstJobKill)
  controller.addInfo(jobsCardLines(jobs, { canKill }))
}

async function killDstJobCommand(controller: ProfileController, rawArgs: string): Promise<void> {
  const snapshot = controller.getSnapshot()
  const host = controller.profileHost
  if (!snapshot.bridgeMethods.includes(BRIDGE_METHODS.dstJobKill)) {
    host.addNotice('job kill needs the dsh-tui bridge with the jobs kill capability in this profile', 'warn')
    return
  }
  const tokens = rawArgs.trim().split(/\s+/).filter(token => token.length > 0)
  if (tokens.length !== 1) {
    host.addNotice('Usage: /jobs kill <id>', 'dim')
    return
  }
  const requested = tokens[0]!
  const sessionId = snapshot.sessionId
  let targetId = requested
  if (snapshot.bridgeMethods.includes(BRIDGE_METHODS.dstJobs)) {
    let listed: { jobs?: unknown }
    try {
      listed = await host.request(BRIDGE_METHODS.dstJobs, { sessionId }) as { jobs?: unknown }
    } catch (error) {
      if (controller.getSnapshot().sessionId !== sessionId) return
      host.addNotice(`jobs failed: ${errorMessage(error)}`, 'err')
      return
    }
    if (controller.getSnapshot().sessionId !== sessionId) return
    const resolved = resolveJobReference(normalizeJobList(listed?.jobs), requested)
    if (resolved.kind === 'none') {
      host.addNotice(`no background job matches "${oneLine(requested, 80)}"`, 'warn')
      return
    }
    if (resolved.kind === 'ambiguous') {
      host.addNotice(`background job id "${oneLine(requested, 80)}" is ambiguous — use a longer prefix`, 'warn')
      return
    }
    targetId = resolved.job.id
  }
  let result: { killed?: unknown }
  try {
    result = await host.request(BRIDGE_METHODS.dstJobKill, { sessionId, jobId: targetId }) as { killed?: unknown }
  } catch (error) {
    if (controller.getSnapshot().sessionId !== sessionId) return
    host.addNotice(`job kill failed: ${errorMessage(error)}`, 'err')
    return
  }
  if (controller.getSnapshot().sessionId !== sessionId) return
  const shownId = oneLine(targetId, 120)
  if (result?.killed === true) host.addNotice(`Kill requested for job ${shownId}`, 'dim')
  else host.addNotice(`Job ${shownId} was already finished`, 'dim')
}

/** `/jobs` — list bounded background jobs; `/jobs kill <id>` requests cancellation. */
export async function showDstJobs(controller: ProfileController, rawArgs: string): Promise<void> {
  const trimmed = String(rawArgs ?? '').trim()
  if (trimmed.length === 0) {
    await listDstJobsCommand(controller)
    return
  }
  const tokens = trimmed.split(/\s+/)
  if (tokens[0]!.toLowerCase() === 'kill') {
    await killDstJobCommand(controller, tokens.slice(1).join(' '))
    return
  }
  controller.profileHost.addNotice('Usage: /jobs [kill <id>]', 'dim')
}

// ---- /subagents --------------------------------------------------------------------------------------------------- //

function subagentStatusColor(status: string): string {
  if (status === 'running') return 'accent'
  if (status === 'idle') return 'accent'
  if (status === 'done') return 'ok'
  if (status === 'error') return 'err'
  if (status === 'external') return 'warn'
  return 'dim'
}

function formatSubagentTokens(tokens: { total: number }): string {
  const total = Number.isFinite(tokens.total) ? Math.max(0, Math.trunc(tokens.total)) : 0
  if (total >= 1_000_000) return `${(total / 1_000_000).toFixed(1)}M tok`
  if (total >= 1_000) return `${(total / 1_000).toFixed(1)}k tok`
  return `${total} tok`
}

/**
 * The crisp `/subagents` card: active children first (with their stable `#n` index, short
 * session id, status, role/provider and newest active tool), then recent finished
 * children, bounded to 12 rows with an overflow row. Any running child adds the
 * `/subagents cancel <#|id>` hint unless `canCancel` is explicitly false.
 */
export function subagentsCardLines(
  rows: readonly DstSubagentRow[],
  options: {
    canCancel?: boolean
    capacity?: DstSubagentCapacity
    diagnostics?: readonly DstSubagentDiagnostic[]
  } = {},
): Span[][] {
  const diagnostics = options.diagnostics ?? []
  if (rows.length === 0 && diagnostics.length === 0) return [[{ text: 'No subagents in this session.', dim: true }]]
  const running = rows.filter(row => row.entry.status === 'running').length
  const idle = rows.filter(row => row.entry.status === 'idle').length
  const finished = rows.length - running - idle
  const counts: string[] = []
  if (running > 0) counts.push(`${running} running`)
  if (idle > 0) counts.push(`${idle} idle`)
  if (finished > 0) counts.push(`${finished} recent`)
  if (diagnostics.length > 0) counts.push(`${diagnostics.length} diagnostic`)
  const capacity = options.capacity !== undefined && options.capacity.limit > 0
    ? ` · capacity ${options.capacity.running}/${options.capacity.limit}`
    : ''
  const out: Span[][] = [[
    { text: `Subagents (${counts.join(' · ')})${capacity}`, color: 'accent', bold: true },
  ]]
  const shown = rows.slice(0, MAX_SUBAGENT_ROWS)
  for (const row of shown) {
    const entry: DstSubagentProgress = row.entry
    const target = dstSubagentTarget(entry)
    const status = oneLine(entry.status, 24) || 'unknown'
    const role = oneLine(entry.path ?? entry.name ?? entry.provider, 80) || 'subagent'
    const provider = oneLine(entry.provider, 64)
    const mode = oneLine(entry.mode, 32)
    const label = oneLine(entry.label, 80)
    const head: Span[] = [
      { text: '  ' },
      { text: `#${row.index}`, bold: true },
      { text: ' · ' },
      { text: shortDisplayId(oneLine(target, 120), 8), dim: true },
      { text: ` · ${status}`, color: subagentStatusColor(status) },
      { text: ` · ${role}` },
    ]
    if (label.length > 0 && label.toLowerCase() !== role.toLowerCase()) head.push({ text: ` · ${label}`, dim: true })
    if (provider.length > 0 && provider.toLowerCase() !== role.toLowerCase()) head.push({ text: ` · ${provider}`, dim: true })
    if (mode.length > 0) head.push({ text: ` · ${mode}`, dim: true })
    if (status === 'running' || status === 'idle') {
      const latest = entry.steps.at(-1)?.text ?? entry.latestText
      if (latest !== undefined) {
        const activity = oneLine(latest, 80)
        if (activity.length > 0) head.push({ text: ` · ${activity}`, dim: true })
      }
      if (typeof entry.elapsedMs === 'number' && Number.isFinite(entry.elapsedMs) && entry.elapsedMs >= 0) {
        head.push({ text: ` · ${formatCardDuration(entry.elapsedMs)}`, dim: true })
      }
    } else {
      const duration = entry.durationMs ?? entry.elapsedMs
      if (typeof duration === 'number' && Number.isFinite(duration) && duration >= 0) {
        head.push({ text: ` · ${formatCardDuration(duration)}`, dim: true })
      }
    }
    if (entry.tokens !== undefined && entry.tokens.total > 0) {
      head.push({ text: ` · ${formatSubagentTokens(entry.tokens)}`, dim: true })
    }
    out.push(head)
  }
  const diagnosticsRoom = Math.max(0, MAX_SUBAGENT_ROWS - shown.length)
  const shownDiagnostics = diagnostics.slice(0, diagnosticsRoom)
  for (const diagnostic of shownDiagnostics) {
    const label = oneLine(diagnostic.path ?? diagnostic.name ?? diagnostic.id, 120) || oneLine(diagnostic.id, 120)
    out.push([
      { text: '  ⚠ ' },
      { text: label, bold: true },
      { text: ` · diagnostic · ${oneLine(diagnostic.reason, 24)}`, color: 'warn' },
    ])
  }
  const overflow = rows.length - shown.length + (diagnostics.length - shownDiagnostics.length)
  if (overflow > 0) {
    out.push([{ text: `  … +${overflow} more`, dim: true }])
  }
  if (running > 0 && options.canCancel !== false) {
    out.push([{ text: '  /subagents cancel <#|id|path>', dim: true }])
  }
  return out
}

type SubagentReference =
  | { kind: 'row'; row: DstSubagentRow }
  | { kind: 'not-running'; row: DstSubagentRow }
  | { kind: 'ambiguous' }
  | { kind: 'none' }

function renderSubagentReference(row: DstSubagentRow): string {
  return `#${row.index} (${shortDisplayId(dstSubagentTarget(row.entry), 8)})`
}

function resolveSubagentReference(rows: readonly DstSubagentRow[], raw: string): SubagentReference {
  const indexMatch = /^#(\d+)$/.exec(raw)
  if (indexMatch !== null) {
    const index = Number(indexMatch[1])
    const row = rows.find(entry => entry.index === index)
    if (row === undefined) return { kind: 'none' }
    return row.entry.status === 'running' ? { kind: 'row', row } : { kind: 'not-running', row }
  }
  const targetOf = (row: DstSubagentRow): string => dstSubagentTarget(row.entry)
  const lower = raw.toLowerCase()
  const matchesName = (row: DstSubagentRow, value: string): boolean => (
    [row.entry.path, row.entry.name, row.entry.label]
      .some(entry => typeof entry === 'string' && entry.length > 0 && entry.toLowerCase() === value.toLowerCase())
  )
  const matchesId = (row: DstSubagentRow, value: string): boolean => (
    targetOf(row) === value || row.childId === value || row.entry.childId === value
    || targetOf(row).toLowerCase() === value.toLowerCase() || row.childId.toLowerCase() === value.toLowerCase()
  )
  const exact = rows.filter(row => matchesId(row, raw) || matchesName(row, raw))
  if (exact.length > 1) return { kind: 'ambiguous' }
  if (exact.length === 1) {
    const row = exact[0]!
    return row.entry.status === 'running' ? { kind: 'row', row } : { kind: 'not-running', row }
  }
  const prefixed = rows.filter(row => {
    const target = targetOf(row).toLowerCase()
    return target.startsWith(lower) || row.childId.toLowerCase().startsWith(lower)
      || row.entry.childId.toLowerCase().startsWith(lower)
      || [row.entry.path, row.entry.name]
        .some(entry => typeof entry === 'string' && entry.length > 0 && entry.toLowerCase().startsWith(lower))
  })
  if (prefixed.length > 1) return { kind: 'ambiguous' }
  if (prefixed.length === 0) return { kind: 'none' }
  const row = prefixed[0]!
  return row.entry.status === 'running' ? { kind: 'row', row } : { kind: 'not-running', row }
}

async function cancelSubagentRow(controller: ProfileController, row: DstSubagentRow): Promise<void> {
  const snapshot = controller.getSnapshot()
  const host = controller.profileHost
  const sessionId = snapshot.sessionId
  const targetSessionId = dstSubagentTarget(row.entry)
  let result: { cancelled?: unknown }
  try {
    result = await host.request(BRIDGE_METHODS.dstSubagentCancel, {
      sessionId,
      targetSessionId,
    }) as { cancelled?: unknown }
  } catch (error) {
    if (controller.getSnapshot().sessionId !== sessionId) return
    host.addNotice(`subagent cancel failed: ${errorMessage(error)}`, 'err')
    return
  }
  if (controller.getSnapshot().sessionId !== sessionId) return
  if (result?.cancelled === true) {
    host.addNotice(`Cancellation requested for subagent ${renderSubagentReference(row)}`, 'dim')
  } else {
    host.addNotice(`Subagent ${renderSubagentReference(row)} was not cancelled`, 'dim')
  }
}

type SubagentSnapshotFetch =
  | { kind: 'unavailable' }
  | { kind: 'stale' }
  | { kind: 'error'; message: string }
  | { kind: 'ok'; snapshot: DstSubagentSnapshot }

async function fetchSubagentSnapshot(
  controller: ProfileController,
  sessionId: string,
): Promise<SubagentSnapshotFetch> {
  if (!controller.getSnapshot().bridgeMethods.includes(BRIDGE_METHODS.dstSubagents)) {
    return { kind: 'unavailable' }
  }
  let raw: unknown
  try {
    raw = await controller.profileHost.request(BRIDGE_METHODS.dstSubagents, { sessionId })
  } catch (error) {
    if (controller.getSnapshot().sessionId !== sessionId) return { kind: 'stale' }
    return { kind: 'error', message: errorMessage(error) }
  }
  if (controller.getSnapshot().sessionId !== sessionId) return { kind: 'stale' }
  const snapshot = normalizeDstSubagentSnapshot(raw)
  if (snapshot.sessionId !== undefined && snapshot.sessionId !== sessionId) return { kind: 'stale' }
  return { kind: 'ok', snapshot }
}

type SubagentRowsResult =
  | { kind: 'ok'; rows: DstSubagentRow[]; diagnostics: DstSubagentDiagnostic[]; capacity?: DstSubagentCapacity }
  | { kind: 'stale' }
  | { kind: 'error'; message: string }

async function loadSubagentRows(controller: ProfileController, sessionId: string): Promise<SubagentRowsResult> {
  const live = dstState(controller.getSnapshot()).subagents
  const fetched = await fetchSubagentSnapshot(controller, sessionId)
  if (fetched.kind === 'stale') return { kind: 'stale' }
  if (fetched.kind === 'error') return { kind: 'error', message: fetched.message }
  if (fetched.kind === 'ok') {
    const current = dstState(controller.getSnapshot())
    const merged = mergeDstSubagentSnapshot(fetched.snapshot.rows, current.subagents, fetched.snapshot.capacity)
    if (Object.keys(merged).length > 0 || Object.keys(current.subagents).length > 0) {
      controller.profileHost.set({ profileState: { ...current, subagents: merged } })
    }
    return {
      kind: 'ok',
      rows: orderDstSubagents(merged),
      diagnostics: fetched.snapshot.diagnostics,
      ...(fetched.snapshot.capacity === undefined ? {} : { capacity: fetched.snapshot.capacity }),
    }
  }
  return { kind: 'ok', rows: orderDstSubagents(live), diagnostics: [] }
}

function subagentRowIsExternal(row: DstSubagentRow): boolean {
  return row.entry.mode === 'external' || row.entry.status === 'external'
}

function overlayWidth(): number {
  const columns = process.stdout.columns ?? 100
  return Math.max(20, Math.min(160, Number.isFinite(columns) ? columns : 100))
}

/**
 * `/subagents` — open the interactive overlay (or show the bounded card on a stub
 * controller), `/subagents <#|id|path>` opens that child's transcript, and
 * `/subagents cancel [#|id|path]` cancels one running child.
 */
export async function showDstSubagents(controller: ProfileController, rawArgs: string): Promise<void> {
  const snapshot = controller.getSnapshot()
  const host = controller.profileHost
  const hasCancel = snapshot.bridgeMethods.includes(BRIDGE_METHODS.dstSubagentCancel)
  const hasList = snapshot.bridgeMethods.includes(BRIDGE_METHODS.dstSubagents)
  const hasSteer = snapshot.bridgeMethods.includes(BRIDGE_METHODS.dstSubagentSteer)
  const trimmed = String(rawArgs ?? '').trim()
  const sessionId = snapshot.sessionId
  const tokens = trimmed.length === 0 ? [] : trimmed.split(/\s+/)
  const action = tokens[0]?.toLowerCase()
  const isCancel = action === 'cancel'
  const isSteerAction = action === 'steer' || action === 'queue'
  if (isSteerAction && !hasSteer) {
    host.addNotice('subagent steer needs the dsh-tui bridge with the subagent steer capability in this profile', 'warn')
    return
  }
  if (!hasCancel && !hasList && !hasSteer) {
    host.addNotice('subagents need the dsh-tui bridge with the subagent interrupt capability in this profile', 'warn')
    return
  }
  const canOverlay = typeof controller.openOverlay === 'function'

  const rowsNow = (): DstSubagentRow[] => orderDstSubagents(dstState(snapshot).subagents)

  if (trimmed.length === 0) {
    let rows: DstSubagentRow[]
    let diagnostics: DstSubagentDiagnostic[] = []
    let capacity: DstSubagentCapacity | undefined
    if (hasList) {
      const loaded = await loadSubagentRows(controller, sessionId)
      if (loaded.kind === 'stale') return
      if (loaded.kind === 'error') {
        host.addNotice(`subagents failed: ${loaded.message}`, 'err')
        return
      }
      rows = loaded.rows
      diagnostics = loaded.diagnostics
      capacity = loaded.capacity
    } else {
      rows = rowsNow()
    }
    if (hasList && canOverlay) {
      openDstSubagentsOverlay(controller, {
        rows,
        diagnostics,
        ...(capacity === undefined ? {} : { capacity }),
      })
      return
    }
    controller.addInfo(subagentsCardLines(rows, {
      canCancel: hasCancel,
      ...(capacity === undefined ? {} : { capacity }),
      ...(diagnostics.length === 0 ? {} : { diagnostics }),
    }))
    return
  }

  if (isSteerAction) {
    const delivery: 'steer' | 'queue' = action === 'queue' ? 'queue' : 'steer'
    const match = /^(?:steer|queue)\s+(\S+)(?:\s+([\s\S]*))?$/i.exec(trimmed)
    const targetToken = match?.[1] ?? ''
    const text = match?.[2] ?? ''
    if (targetToken.length === 0 || text.trim().length === 0) {
      host.addNotice(`Usage: /subagents ${delivery} <#|id|path> <text>`, 'dim')
      return
    }
    let rows: DstSubagentRow[]
    if (hasList) {
      const loaded = await loadSubagentRows(controller, sessionId)
      if (loaded.kind === 'stale') return
      if (loaded.kind === 'error') {
        host.addNotice(`subagents failed: ${loaded.message}`, 'err')
        return
      }
      rows = loaded.rows
    } else {
      rows = rowsNow()
    }
    const live = controller.getSnapshot()
    if (live.sessionId !== sessionId) return
    if (!live.bridgeMethods.includes(BRIDGE_METHODS.dstSubagentSteer)) {
      host.addNotice('subagent steer needs the dsh-tui bridge with the subagent steer capability in this profile', 'warn')
      return
    }
    const resolved = resolveSubagentReference(rows, targetToken)
    if (resolved.kind === 'none') {
      host.addNotice(`no subagent matches "${oneLine(targetToken, 80)}"`, 'warn')
      return
    }
    if (resolved.kind === 'ambiguous') {
      host.addNotice(`subagent id "${oneLine(targetToken, 80)}" is ambiguous — use a longer prefix`, 'warn')
      return
    }
    const row = resolved.row
    const mode = row.entry.mode
    if (row.entry.status === 'external' || (mode !== undefined && mode !== 'continuable')) {
      host.addNotice(
        `Subagent ${renderSubagentReference(row)} is not continuable (mode ${oneLine(mode ?? 'external', 32)})`,
        'warn',
      )
      return
    }
    let receipt: { messageId?: unknown } | undefined
    try {
      receipt = await host.request(BRIDGE_METHODS.dstSubagentSteer, {
        sessionId,
        childSessionId: dstSubagentTarget(row.entry),
        text,
        delivery,
      }) as { messageId?: unknown } | undefined
    } catch (error) {
      if (controller.getSnapshot().sessionId !== sessionId) return
      host.addNotice(`subagent ${delivery} failed: ${errorMessage(error)}`, 'err')
      return
    }
    if (controller.getSnapshot().sessionId !== sessionId) return
    const messageId = typeof receipt?.messageId === 'string' ? oneLine(receipt.messageId, 120) : ''
    const label = delivery === 'queue' ? 'Queue sent' : 'Steer sent'
    host.addNotice(
      `${label} to subagent ${renderSubagentReference(row)}${messageId.length === 0 ? '' : ` · ${messageId}`}`,
      'dim',
    )
    return
  }

  if (!isCancel) {
    if (tokens.length > 1) {
      host.addNotice('Usage: /subagents [<#|id|path>|cancel [#|id|path]]', 'dim')
      return
    }
    let rows: DstSubagentRow[]
    let diagnostics: DstSubagentDiagnostic[] = []
    let capacity: DstSubagentCapacity | undefined
    if (hasList) {
      const loaded = await loadSubagentRows(controller, sessionId)
      if (loaded.kind === 'stale') return
      if (loaded.kind === 'error') {
        host.addNotice(`subagents failed: ${loaded.message}`, 'err')
        return
      }
      rows = loaded.rows
      diagnostics = loaded.diagnostics
      capacity = loaded.capacity
    } else {
      rows = rowsNow()
    }
    const live = controller.getSnapshot()
    if (live.sessionId !== sessionId) return
    const resolved = resolveSubagentReference(rows, tokens[0]!)
    if (resolved.kind === 'none') {
      host.addNotice(`no subagent matches "${oneLine(tokens[0], 80)}"`, 'warn')
      return
    }
    if (resolved.kind === 'ambiguous') {
      host.addNotice(`subagent id "${oneLine(tokens[0], 80)}" is ambiguous — use a longer prefix`, 'warn')
      return
    }
    const row = resolved.row
    const hasTranscript = live.bridgeMethods.includes(BRIDGE_METHODS.dstSubagentTranscript)
    if (subagentRowIsExternal(row)) {
      if (hasTranscript && canOverlay) {
        openDstSubagentsOverlay(controller, {
          rows,
          diagnostics,
          ...(capacity === undefined ? {} : { capacity }),
          initialTab: 1,
          selectedId: row.childId,
        })
        return
      }
      host.addNotice(`Subagent ${renderSubagentReference(row)} is external and has no local transcript`, 'warn')
      return
    }
    if (hasTranscript && canOverlay) {
      openDstSubagentsOverlay(controller, {
        rows,
        diagnostics,
        ...(capacity === undefined ? {} : { capacity }),
        initialTab: 1,
        selectedId: row.childId,
      })
      return
    }
    if (!hasTranscript) {
      host.addNotice('subagent transcript needs the dsh-tui bridge with the subagent transcript capability in this profile', 'warn')
      return
    }
    const fetched = await fetchDstSubagentTranscript(controller, sessionId, dstSubagentTarget(row.entry))
    if (fetched.kind === 'stale') return
    if (fetched.kind === 'unavailable') {
      host.addNotice('subagent transcript is unavailable in this bridge', 'warn')
      return
    }
    if (fetched.kind === 'error') {
      host.addNotice(`subagent transcript failed: ${fetched.message}`, 'err')
      return
    }
    controller.addInfo(transcriptCardLines(fetched.transcript, overlayWidth(), row))
    return
  }

  if (!hasCancel) {
    host.addNotice('subagent cancel needs the dsh-tui bridge with the subagent interrupt capability in this profile', 'warn')
    return
  }
  const args = tokens.slice(1)
  if (args.length > 1) {
    host.addNotice('Usage: /subagents cancel [#|id|path]', 'dim')
    return
  }
  let rows: DstSubagentRow[]
  if (hasList) {
    const loaded = await loadSubagentRows(controller, sessionId)
    if (loaded.kind === 'stale') return
    if (loaded.kind === 'error') {
      host.addNotice(`subagents failed: ${loaded.message}`, 'err')
      return
    }
    rows = loaded.rows
  } else {
    rows = rowsNow()
  }
  if (args.length === 0) {
    const running = rows.filter(row => row.entry.status === 'running')
    if (running.length === 0) {
      host.addNotice('No subagents are running', 'dim')
      return
    }
    if (running.length > 1) {
      host.addNotice(`${running.length} subagents are running — choose one with /subagents cancel <#|id|path>`, 'dim')
      return
    }
    await cancelSubagentRow(controller, running[0]!)
    return
  }
  const resolved = resolveSubagentReference(rows, args[0]!)
  if (resolved.kind === 'none') {
    host.addNotice(`no subagent matches "${oneLine(args[0], 80)}"`, 'warn')
    return
  }
  if (resolved.kind === 'ambiguous') {
    host.addNotice(`subagent id "${oneLine(args[0], 80)}" is ambiguous — use a longer prefix`, 'warn')
    return
  }
  if (resolved.kind === 'not-running') {
    host.addNotice(`Subagent ${renderSubagentReference(resolved.row)} is not running`, 'dim')
    return
  }
  await cancelSubagentRow(controller, resolved.row)
}
