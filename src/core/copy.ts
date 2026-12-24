/**
 * `/copy` resolution: what the user asked for — the last reply, an earlier reply by
 * position, or a fenced code block from those replies — and what to say when there is
 * nothing to copy. Pure: it reads the transcript's items and returns text, never touching
 * the clipboard itself.
 */

/** What a transcript item has to expose to be copied: its kind and its text. */
export interface CopySourceItem {
  kind: string
  text?: string
}

/** The outcome of resolving `/copy`: the text to put on the clipboard, or a notice to show. */
export type CopyResolution =
  | { ok: true; text: string; flash: string }
  | { ok: false; notice: string }

const USAGE = 'Usage: /copy [n | code [n]]'

function plural(count: number, one: string, many: string = `${one}s`): string {
  return `${count} ${count === 1 ? one : many}`
}

/** Assistant replies, newest first. */
function assistantReplies(items: readonly CopySourceItem[]): string[] {
  const replies: string[] = []
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const item = items[index]
    if (item !== undefined && item.kind === 'assistant' && typeof item.text === 'string') replies.push(item.text)
  }
  return replies
}

export interface CodeBlock {
  /** The code itself: the fence lines are dropped, the body is verbatim. */
  text: string
  /** How many lines the body has (an empty block counts as 0). */
  lines: number
}

/**
 * The fenced code blocks in one reply, in document order. Both ``` and ~~~ fences close,
 * and a fence that never closes (an answer still streaming) still yields its body.
 */
export function fencedCodeBlocks(reply: string): CodeBlock[] {
  const blocks: CodeBlock[] = []
  let open: { fence: string; body: string[] } | undefined
  for (const line of reply.split('\n')) {
    const marker = /^\s*(`{3,}|~{3,})(.*)$/.exec(line)
    if (open === undefined) {
      if (marker !== null) open = { fence: marker[1] ?? '```', body: [] }
      continue
    }
    const closes = marker !== null
      && (marker[1] ?? '').startsWith(open.fence.slice(0, 1))
      && (marker[1] ?? '').length >= open.fence.length
      && (marker[2] ?? '').trim().length === 0
    if (closes) {
      blocks.push({ text: open.body.join('\n'), lines: open.body.length })
      open = undefined
      continue
    }
    open.body.push(line)
  }
  if (open !== undefined && open.body.length > 0) {
    blocks.push({ text: open.body.join('\n'), lines: open.body.length })
  }
  return blocks
}

/** Every code block in the recent replies, newest first (and last-in-reply first). */
function recentCodeBlocks(replies: readonly string[]): CodeBlock[] {
  const out: CodeBlock[] = []
  for (const reply of replies) {
    const blocks = fencedCodeBlocks(reply)
    for (let index = blocks.length - 1; index >= 0; index -= 1) {
      const block = blocks[index]
      if (block !== undefined) out.push(block)
    }
  }
  return out
}

/** A positive whole number written as a plain token, or undefined for anything else. */
function positiveInteger(token: string | undefined): number | undefined {
  if (token === undefined || !/^[0-9]+$/.test(token)) return undefined
  const value = Number.parseInt(token, 10)
  return Number.isSafeInteger(value) && value > 0 ? value : undefined
}

function copyText(text: string): CopyResolution {
  return { ok: true, text, flash: `Copied ${text.length} characters` }
}

function missingReply(replies: number, wanted: number): CopyResolution {
  if (replies === 0) return { ok: false, notice: 'Nothing to copy yet.' }
  return { ok: false, notice: `There is no reply #${wanted}: this session has ${plural(replies, 'reply', 'replies')}.` }
}

/**
 * Resolve `/copy`'s argument:
 * - `''` or `1` — the newest assistant reply;
 * - a positive integer `n` — the nth-most-recent reply;
 * - `code` / `code n` — the nth-most-recent fenced code block across the replies;
 * - anything else — the usage notice.
 */
export function assistantReplyText(items: readonly CopySourceItem[], args: string): CopyResolution {
  const tokens = args.trim().split(/\s+/).filter(token => token.length > 0)
  const replies = assistantReplies(items)

  if (tokens.length === 0 || (tokens.length === 1 && tokens[0] === '1')) {
    const text = replies[0]
    return text === undefined ? { ok: false, notice: 'Nothing to copy yet.' } : copyText(text)
  }

  if (tokens[0] === 'code') {
    if (tokens.length > 2) return { ok: false, notice: USAGE }
    const wanted = tokens.length === 1 ? 1 : positiveInteger(tokens[1])
    if (wanted === undefined) return { ok: false, notice: USAGE }
    const blocks = recentCodeBlocks(replies)
    const block = blocks[wanted - 1]
    if (block === undefined) {
      if (blocks.length === 0) return { ok: false, notice: 'No fenced code block in the recent replies.' }
      return { ok: false, notice: `There is no code block #${wanted}: the recent replies have ${plural(blocks.length, 'block')}.` }
    }
    return { ok: true, text: block.text, flash: `Copied code block (${plural(block.lines, 'line')})` }
  }

  if (tokens.length > 1) return { ok: false, notice: USAGE }
  const wanted = positiveInteger(tokens[0])
  if (wanted === undefined) return { ok: false, notice: USAGE }
  const text = replies[wanted - 1]
  return text === undefined ? missingReply(replies.length, wanted) : copyText(text)
}
