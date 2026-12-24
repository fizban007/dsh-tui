export interface FileDiff {
  path: string
  oldText: string | null
  newText: string
}

export interface DiffLine {
  type: 'add' | 'del' | 'ctx'
  text: string
}

export function parseArgs(raw: string): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(raw)
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed as Record<string, unknown>
  } catch { /* not JSON */ }
  return undefined
}

function oneLine(value: unknown): string {
  if (typeof value === 'string') return value.replace(/\s+/g, ' ').trim()
  if (value === undefined || value === null) return ''
  return JSON.stringify(value)
}

function clip(text: string, limit: number): string {
  return text.length > limit ? `${text.slice(0, Math.max(1, limit - 1))}…` : text
}

/** A short, human summary of a tool call's arguments. */
export function toolArgSummary(name: string, raw: string, limit = 90): string {
  const args = parseArgs(raw)
  if (args === undefined) return clip(oneLine(raw), limit)
  const first = (...keys: string[]): string | undefined => {
    for (const key of keys) {
      const value = args[key]
      if (typeof value === 'string' && value.trim().length > 0) return value
    }
    return undefined
  }
  let summary: string | undefined
  switch (name) {
    case 'bash':
    case 'pwsh':
      summary = first('command')
      break
    case 'read':
    case 'read_image':
    case 'write':
    case 'edit':
      summary = first('file_path', 'path')
      break
    case 'apply_patch':
      summary = first('patch', 'input')?.split('\n')[0]
      break
    case 'glob':
      summary = [first('pattern'), first('path')].filter(Boolean).join(' in ')
      break
    case 'grep':
      summary = [first('pattern'), first('path')].filter(Boolean).join(' in ')
      break
    case 'skill':
      summary = first('skill', 'name')
      break
    case 'ask_user_question':
    case 'scout':
    case 'audit':
      summary = first('question')
      break
    case 'modify':
      summary = first('task')
      break
    default: {
      const entry = Object.entries(args).find(([, value]) => typeof value === 'string' && value.length > 0)
      summary = entry === undefined ? undefined : `${entry[0]}: ${oneLine(entry[1])}`
    }
  }
  if (summary === undefined || summary.length === 0) {
    const entry = Object.entries(args).find(([, value]) => typeof value === 'string' && value.length > 0)
    return entry === undefined ? '' : clip(`${entry[0]}: ${oneLine(entry[1])}`, limit)
  }
  return clip(summary, limit)
}

export function textFromBlocks(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .map((block: any) => (block?.type === 'text' ? String(block.text ?? '') : block?.type === 'image' ? '[image]' : ''))
    .filter(text => text.length > 0)
    .join('\n')
}

/** Unwrap the fs tools' `<path>…</path><content>…</content>` envelope when present. */
export function cleanToolOutput(raw: string): string {
  const pathMatch = /<path>([\s\S]*?)<\/path>/.exec(raw)
  const contentMatch = /<content>\n?([\s\S]*?)\n?<\/content>/.exec(raw)
  if (contentMatch === null) return raw
  const body = contentMatch[1] ?? ''
  return pathMatch === null ? body : `${pathMatch[1] ?? ''}\n${body}`.trim()
}

/** Narrow the tool result's opaque meta to file diffs (shape: { diffs: FileDiff[] }). */
export function diffsFromMeta(meta: unknown): FileDiff[] | undefined {
  if (meta === null || typeof meta !== 'object') return undefined
  const diffs = (meta as { diffs?: unknown }).diffs
  if (!Array.isArray(diffs)) return undefined
  const files: FileDiff[] = []
  for (const entry of diffs) {
    if (entry === null || typeof entry !== 'object') continue
    const record = entry as Record<string, unknown>
    if (typeof record.path !== 'string' || typeof record.newText !== 'string') continue
    const oldText = typeof record.oldText === 'string' ? record.oldText : null
    files.push({ path: record.path, oldText, newText: record.newText })
  }
  return files.length === 0 ? undefined : files
}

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

const FLARE_WORKER_TOOLS = new Set(['scout', 'audit', 'modify'])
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

/** Line-level LCS diff; large inputs fall back to a whole-block replacement. */
export function diffLines(oldText: string | null, newText: string): DiffLine[] {
  const next = newText.split('\n')
  if (oldText === null) return next.map(text => ({ type: 'add' as const, text }))
  const prev = oldText.split('\n')
  if (prev.length * next.length > 250_000) {
    return [...prev.map(text => ({ type: 'del' as const, text })), ...next.map(text => ({ type: 'add' as const, text }))]
  }
  const rows = prev.length
  const cols = next.length
  const lcs: number[][] = Array.from({ length: rows + 1 }, () => new Array<number>(cols + 1).fill(0))
  for (let i = rows - 1; i >= 0; i--) {
    for (let j = cols - 1; j >= 0; j--) {
      lcs[i]![j] = prev[i] === next[j] ? (lcs[i + 1]![j + 1]! + 1) : Math.max(lcs[i + 1]![j]!, lcs[i]![j + 1]!)
    }
  }
  const raw: DiffLine[] = []
  let i = 0
  let j = 0
  while (i < rows && j < cols) {
    if (prev[i] === next[j]) {
      raw.push({ type: 'ctx', text: prev[i] ?? '' })
      i++; j++
    } else if (lcs[i + 1]![j]! >= lcs[i]![j + 1]!) {
      raw.push({ type: 'del', text: prev[i] ?? '' })
      i++
    } else {
      raw.push({ type: 'add', text: next[j] ?? '' })
      j++
    }
  }
  while (i < rows) { raw.push({ type: 'del', text: prev[i] ?? '' }); i++ }
  while (j < cols) { raw.push({ type: 'add', text: next[j] ?? '' }); j++ }
  return withContext(raw, 2)
}

function withContext(lines: DiffLine[], radius: number): DiffLine[] {
  const keep = new Array<boolean>(lines.length).fill(false)
  for (let index = 0; index < lines.length; index++) {
    if (lines[index]!.type === 'ctx') continue
    for (let k = Math.max(0, index - radius); k <= Math.min(lines.length - 1, index + radius); k++) keep[k] = true
  }
  const out: DiffLine[] = []
  let gap = false
  for (let index = 0; index < lines.length; index++) {
    if (keep[index] === true) {
      out.push(lines[index]!)
      gap = false
    } else if (!gap && out.length > 0) {
      out.push({ type: 'ctx', text: '…' })
      gap = true
    }
  }
  return out
}

export function diffCounts(lines: DiffLine[]): { added: number; removed: number } {
  let added = 0
  let removed = 0
  for (const line of lines) {
    if (line.type === 'add') added++
    if (line.type === 'del') removed++
  }
  return { added, removed }
}
