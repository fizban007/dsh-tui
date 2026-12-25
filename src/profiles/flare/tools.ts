/**
 * The Flare provider's worker tool surface: the tool names its catalog exposes and
 * the envelope parser for their text results.
 *
 * Moved out of `src/core/tools.ts` so the core carries no Flare-specific parsing;
 * `src/profiles/flare/` owns it and the core reaches it through the profile seam.
 */

export interface FlarePin {
  header: string
  path?: string
  start?: number
  end?: number
  note?: string
  snippet: string
}

export interface FlareConflict {
  path: string
  reason: string
  /** Candidate files the merge preserved beside the conflicted path (binary conflicts). */
  candidates: string[]
  /** The modify worker that owns the conflicted change (sibling conflicts only). */
  owner?: string
}

export interface FlareWorkerResult {
  success: boolean
  summary: string
  pins: FlarePin[]
  droppedPins: number
  imagePins: string[]
  files: Array<{ path: string; added: number; removed: number }>
  added: number
  removed: number
  /** Files the parallel-modify merge could not apply cleanly (this worker's own changes). */
  conflicts: FlareConflict[]
  /** Files another modify worker in the batch could not merge cleanly, with their owner. */
  siblingConflicts: FlareConflict[]
  diff?: string
  diffTruncated: boolean
  noChanges: boolean
}

/** The Flare worker tools: the calls that render as their own lane. */
export const FLARE_WORKER_TOOLS = new Set(['scout', 'audit', 'modify'])

const FLARE_SECTION = /\n\n(?:Pins \(verbatim from disk\):|Image pins \(attached visually in order from disk\):|Diff: \(no repository changes\)|Changed files \(|Conflicts \(|Sibling conflicts \(|\[worker reported failure;)/

/** Parse the `- <path> — <reason>[; candidates: a, b][ (owner: …)]` lines of a conflicts block. */
function parseConflictLines(lines: string[], withOwner: boolean): FlareConflict[] {
  const out: FlareConflict[] = []
  for (const line of lines) {
    if (line.length === 0 && out.length === 0) continue
    const parsed = /^- (.+?) — (.*)$/.exec(line)
    if (parsed === null) break
    let details = parsed[2] ?? ''
    let owner: string | undefined
    if (withOwner) {
      const match = / \(owner: (.*)\)$/.exec(details)
      if (match !== null) {
        owner = match[1]
        details = details.slice(0, match.index)
      }
    }
    const candidates = /; candidates: (.*)$/.exec(details)?.[1]?.split(', ').map(name => name.trim()).filter(name => name.length > 0) ?? []
    const reason = details.replace(/; candidates: .*$/, '').trim()
    out.push({ path: parsed[1] ?? '', reason, candidates, ...(owner === undefined ? {} : { owner }) })
  }
  return out
}

/** Parse the text envelope returned by flare's scout/audit/modify worker tools. */
export function flareWorkerResult(name: string, raw: string): FlareWorkerResult | undefined {
  if (!FLARE_WORKER_TOOLS.has(name)) return undefined
  const match = /^success:[ \t]*(true|false)\r?\nSummary:[ \t]*([\s\S]*)$/.exec(raw)
  if (match === null) return undefined
  const body = match[2] ?? ''
  const section = FLARE_SECTION.exec(body)
  const cut = section?.index ?? body.length
  const summary = body.slice(0, cut).trim()
  const rest = body.slice(cut)

  const pins: FlarePin[] = []
  let droppedPins = 0
  const pinsBlock = /\n\nPins \(verbatim from disk\):([\s\S]*?)(?=\n\n(?:Image pins \(attached visually|Diff: \(no repository changes\)|Changed files \(|Conflicts \(|Sibling conflicts \(|\[worker reported failure;)|$)/.exec(rest)?.[1] ?? ''
  if (pinsBlock.length > 0) {
    const headerRe = /(?:^|\n)--- (.+?):(\d+)-(\d+)(?: \((.*)\))? ---\n/g
    const headers: Array<{ index: number; end: number; pin: FlarePin }> = []
    let found: RegExpExecArray | null
    while ((found = headerRe.exec(pinsBlock)) !== null) {
      headers.push({
        index: found.index,
        end: headerRe.lastIndex,
        pin: {
          header: `--- ${found[1] ?? ''}:${found[2] ?? ''}-${found[3] ?? ''}${found[4] === undefined ? '' : ` (${found[4]})`} ---`,
          path: found[1], start: Number(found[2]), end: Number(found[3]),
          ...(found[4] === undefined ? {} : { note: found[4] }),
          snippet: '',
        },
      })
    }
    for (let i = 0; i < headers.length; i++) {
      const current = headers[i]!
      const next = headers[i + 1]
      let snippet = pinsBlock.slice(current.end, next === undefined ? pinsBlock.length : next.index)
      snippet = snippet.replace(/\n*\[dropped \d+ invalid\/out-of-repo pin reference\(s\)\]\s*$/, '').replace(/\n+$/, '')
      current.pin.snippet = snippet
      pins.push(current.pin)
    }
  }
  const dropped = /\[dropped (\d+) invalid\/out-of-repo pin reference/.exec(rest)
  if (dropped !== null) droppedPins = Number(dropped[1] ?? 0)
  const imagePins = (rest.match(/^\[image \d+\] .*$/gm) ?? [])
  const changed = /\n\nChanged files \((\d+), \+(\d+) -(\d+)\): ([^\n]*)/.exec(rest)
  const files: Array<{ path: string; added: number; removed: number }> = []
  if (changed !== null) {
    for (const part of (changed[4] ?? '').split(', ')) {
      const file = /^(.+) \(\+(\d+) -(\d+)\)$/.exec(part)
      if (file !== null) files.push({ path: file[1] ?? '', added: Number(file[2]), removed: Number(file[3]) })
    }
  }
  // Parallel-modify merge conflicts: `- <path> — <reason>[; candidates: a, b]`. The
  // `Conflicts (N)` block is this worker's own change; `Sibling conflicts (N)` names
  // files other modify workers in the batch could not merge, each with its owner.
  const conflictBlock = /\n\nConflicts \((\d+)\)[^\n]*:\n([\s\S]*?)(?=\n\nSibling conflicts \(|$)/.exec(rest)?.[2] ?? ''
  const conflicts = parseConflictLines(conflictBlock.split('\n'), false)
  const siblingBlock = /\n\nSibling conflicts \((\d+)\)[^\n]*:\n([\s\S]*)$/.exec(rest)?.[2] ?? ''
  const siblingConflicts = parseConflictLines(siblingBlock.split('\n'), true)
  const fence = /```diff\r?\n([\s\S]*?)\r?\n?```/.exec(rest)
  const diff = fence?.[1]
  let added = changed === null ? 0 : Number(changed[2] ?? 0)
  let removed = changed === null ? 0 : Number(changed[3] ?? 0)
  if (diff !== undefined && changed === null) {
    for (const line of diff.split('\n')) {
      if (line.startsWith('+') && !line.startsWith('+++')) added++
      else if (line.startsWith('-') && !line.startsWith('---')) removed++
    }
  }
  return {
    success: match[1] === 'true',
    summary,
    pins,
    droppedPins,
    imagePins,
    files,
    added,
    removed,
    conflicts,
    siblingConflicts,
    ...(diff === undefined ? {} : { diff }),
    diffTruncated: diff !== undefined && /\.\.\. \[truncated \d+ remaining diff line/.test(diff),
    noChanges: /\n\nDiff: \(no repository changes\)/.test(rest),
  }
}

/**
 * The argument summary the Flare worker tools prefer: the mission (`question` for
 * scout/audit, `task` for modify) or, for a worker `grep`, the pattern and the
 * narrowed path — rather than the raw JSON arguments.
 */
export function flareToolArgSummary(name: string, args: Record<string, unknown>): string | undefined {
  if (name === 'grep') {
    const pattern = typeof args.pattern === 'string' ? args.pattern.replace(/\s+/g, ' ').trim() : ''
    if (pattern.length === 0) return undefined
    const where = typeof args.path === 'string' ? args.path.replace(/\s+/g, ' ').trim() : ''
    // `.` is the whole-repository default, so `grep(pattern)` reads cleaner than `grep(pattern, .)`.
    return where.length === 0 || where === '.' ? pattern : `${pattern}, ${where}`
  }
  const key = name === 'modify' ? 'task' : (name === 'scout' || name === 'audit') ? 'question' : undefined
  if (key === undefined) return undefined
  const value = args[key]
  if (typeof value !== 'string') return undefined
  const one = value.replace(/\s+/g, ' ').trim()
  return one.length > 0 ? one : undefined
}
