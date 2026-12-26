/**
 * CommonMark / GFM markdown to styled rows, powered by `marked`'s token stream.
 *
 * The renderer is profile-agnostic and pure (no terminal, no Ink, no theme object): it turns
 * a markdown string into `RenderedLine[]` of `Span`s whose colour names are the palette's
 * keys. Everything the transcript needs is rendered here — inline emphasis, code spans and
 * links, headings, blockquotes, nested/task lists, fenced code blocks (with our open-right
 * frame), GFM tables (with the narrow-terminal vertical fallback), rules and raw HTML.
 *
 * Two invariants hold for every emitted row:
 * - no span ever contains a `\n` (fullscreen renders exactly `viewportHeight` rows);
 * - `cellWidth(plain(row.spans)) <= width`, so a row can never wrap into a second one.
 *
 * `marked`'s lexer is the only markdown parser left; the row grammar (gutters, alignment,
 * code frames, table padding) is ours, which is why tables are re-split from the raw source
 * (GFM requires escaping pipes inside code spans, models rarely do, and a pipe inside
 * `` `x | y` `` must stay in its cell).
 */
import { realpathSync, statSync } from 'node:fs'
import { isAbsolute, relative, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Lexer, Marked, type Token, type TokenizerExtension, type Tokens } from 'marked'
import { highlightCodeBlock } from './highlight.js'
import {
  cellWidth, fitText, mergeSpans, plain, safeHref, stripTerminalControls, wrapParagraphs, type RenderedLine, type Span,
} from './text.js'

// ---- marked: one configured instance, plus the CJK-adjacent strong emphasis fix ------------- //

/**
 * Scripts whose prose does not space after punctuation. CJK punctuation itself is excluded: a
 * closer followed by punctuation is already right-flanking per CommonMark, so the built-in
 * tokenizer closes it.
 */
const CJK_AFTER_CLOSER = '[\u3040-\u30FF\u3400-\u4DBF\u4E00-\u9FFF\uAC00-\uD7AF\uFF00-\uFFEF]'

/**
 * `**body<punct>**` glued to the scripts above. The body excludes `*` (triple runs stay with
 * the built-in tokenizer), line breaks and backticks (code-span straddling).
 */
const CJK_STRONG = new RegExp('^\\*\\*([^*\\n`]+?\\p{P})\\*\\*(?=' + CJK_AFTER_CLOSER + ')', 'u')

/**
 * CommonMark cannot close `**label：**text` in CJK prose: the closing delimiter run must be
 * right-flanking, and a run preceded by a punctuation mark only qualifies when whitespace or
 * more punctuation follows. Chinese does not space after punctuation, so the shape models
 * write for emphasis labels stays literal. This takes over exactly that shape and declines
 * everything else (so the ASCII `**note:**see` stays literal, as on GitHub).
 */
const CJK_EMPHASIS_EXTENSIONS: readonly TokenizerExtension[] = [
  {
    name: 'cjkStrong',
    level: 'inline',
    start: (source: string): number | undefined => {
      const index = source.indexOf('**')
      return index >= 0 ? index : undefined
    },
    tokenizer(src: string): Tokens.Strong | undefined {
      const match = CJK_STRONG.exec(src)
      if (match === null) return undefined
      const text = match[1] ?? ''
      return { type: 'strong', raw: match[0], text, tokens: this.lexer.inlineTokens(text, []) }
    },
  },
]

/**
 * The shared lexer. `gfm` turns on tables, task lists and `~~strikethrough~~` (marked's `del`
 * pairs only double tildes, so `~100` stays literal); `breaks: false` keeps a soft line break
 * a space, the way CommonMark specifies.
 */
const marked = new Marked({ gfm: true, breaks: false })
marked.use({ extensions: [...CJK_EMPHASIS_EXTENSIONS] })

// ---- lexer cache + plain-text fast path ------------------------------------------------------ //

/** Bound on the block-token LRU: entry count and total source characters held. */
const LEX_CACHE_MAX_ENTRIES = 1000
const LEX_CACHE_MAX_CHARS = 200 * 1024
/** Sources longer than this are lexed but never cached (a streaming answer would thrash it). */
const LEX_CACHE_MAX_SOURCE = 20 * 1024

const lexCache = new Map<string, readonly Token[]>()
let lexCacheChars = 0

/** `marked.lexer` behind a bounded LRU, keyed by source (block tokens do not depend on width). */
function lexBlocks(source: string): readonly Token[] {
  if (source.length > LEX_CACHE_MAX_SOURCE) return marked.lexer(source)
  const hit = lexCache.get(source)
  if (hit !== undefined) {
    // Refresh recency: re-insert so the LRU's first key is the oldest.
    lexCache.delete(source)
    lexCache.set(source, hit)
    return hit
  }
  const tokens = marked.lexer(source)
  lexCache.set(source, tokens)
  lexCacheChars += source.length
  while (lexCache.size > 1 && (lexCache.size > LEX_CACHE_MAX_ENTRIES || lexCacheChars > LEX_CACHE_MAX_CHARS)) {
    const oldest = lexCache.keys().next().value
    if (oldest === undefined) break
    lexCache.delete(oldest)
    lexCacheChars -= oldest.length
  }
  return tokens
}

/**
 * Characters that can start a markdown construct; anything else is a plain paragraph.
 * `+` (bullet lists), `:`/`<` (autolinks, `<https://…>`) and `=` (`===` setext headings)
 * are included: prose that carries them must reach the lexer.
 */
const MARKDOWN_TRIGGER = /[#*`|[>\-_~$\\&<+:=]/

/**
 * Whether a source cannot contain markdown: no syntax characters, no blank line, no numbered
 * list and no indented code. Plain prose (the common case for a one-line summary) skips
 * `marked.lexer` entirely.
 */
function looksPlain(source: string): boolean {
  if (MARKDOWN_TRIGGER.test(source)) return false
  if (source.includes('\n\n')) return false
  if (/(^|\n)[ \t]*\d+[.)]\s/.test(source)) return false
  if (/(^|\n)[ \t]{4}\S/.test(source)) return false
  return true
}

// ---- HTML entities --------------------------------------------------------------------------- //

const NAMED_ENTITIES: Record<string, string> = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', '#39': "'",
}

/**
 * Decode the character references `marked` (or a model writing literal HTML) leaves in text:
 * `&amp; &lt; &gt; &quot; &#39;` and the numeric forms. Terminal text must never show
 * `&lt;` where the model wrote `<`, or `&amp;&amp;` where it wrote `&&`. Unknown names are
 * left alone rather than mangled.
 *
 * This is applied to the **raw** source of a text token (`token.raw`), never to the
 * `token.text` marked already decoded: marked turns a numeric reference such as `&#10;` or
 * `&#x1b;` into the live character while lexing, so reading `text` would hand a real newline
 * (or an ESC) to the terminal from text the model only wrote. Decoding `raw` keeps a
 * control-character reference literal (the rule below) and a plain one (`&#65;`) decoded.
 */
function decodeEntities(text: string): string {
  if (!text.includes('&')) return text
  return text.replace(/&(#[xX][0-9a-fA-F]+|#[0-9]+|[a-zA-Z][a-zA-Z0-9]{1,31});/g, (whole, body: string) => {
    if (body.startsWith('#')) {
      const hex = body[1] === 'x' || body[1] === 'X'
      const code = Number.parseInt(body.slice(hex ? 2 : 1), hex ? 16 : 10)
      // A control reference (`&#0;`, `&#27;`, `&#x1b;`, `&#x9b;`…) stays literal: decoding it
      // would hand a live ESC/C1 byte to the terminal from text the model merely wrote.
      if (!Number.isFinite(code) || code <= 0 || code > 0x10ffff) return whole
      if (code < 0x20 || (code >= 0x7f && code <= 0x9f)) return whole
      try {
        return String.fromCodePoint(code)
      } catch {
        return whole
      }
    }
    return NAMED_ENTITIES[body] ?? whole
  })
}

// ---- clickable file references ---------------------------------------------------------------- //

/** Whether `candidate` sits strictly inside `root` (equal to it does not count). */
function isInside(root: string, candidate: string): boolean {
  const rel = relative(root, candidate)
  return rel.length > 0 && !rel.startsWith('..') && !isAbsolute(rel)
}

/**
 * A workspace file reference a model (or a tool) wrote, as a `file://` hyperlink target:
 * `src/ui/App.tsx`, `src/ui/App.tsx:42`, `src/ui/App.tsx:42:10` or an absolute path inside the
 * session's working directory. Strict on purpose — it needs a path separator, a file
 * extension and no whitespace, control or colon characters — so prose words, URLs and
 * `node:fs`-style specifiers never become links.
 *
 * The reference is confined to `cwd` (the session's working directory): an absolute path
 * outside it is rejected on the lexical path alone, before the filesystem is touched at all
 * (so `/etc/passwd`, `../outside/file.ts` — and the automount a `/net/...` probe could
 * trigger — stay plain text), and what survives is then resolved through `realpathSync` on
 * both sides, required to be a regular file, and refused when the real target escapes the
 * real `cwd` (an outbound symlink). Directories and `.app`-style bundles are never linked.
 *
 * The target is the plain canonical `pathToFileURL(realPath).href`: the `:line` suffix is
 * dropped, because terminal openers (Ghostty, WezTerm, VS Code, Orca and Linux `xdg-open`
 * alike) open a `file://` URL with a `#L` fragment inconsistently, while the bare URL always
 * lands on the file.
 */
/**
 * Bound on the caches behind {@link resolveFileHref}: the `realpathSync(cwd)` answers (one per
 * workspace) and the resolved `(cwd, token)` answers. Both are bounded LRU maps, because a
 * session can visit many working directories and a transcript can name thousands of distinct
 * code spans (v0.5.6 Phase 2).
 */
const REAL_ROOT_CACHE_MAX_ENTRIES = 64
const FILE_HREF_CACHE_MAX_ENTRIES = 2000

/** `resolve(cwd)` → `realpathSync(cwd)`, refreshed on use, evicted oldest-first. */
const realRootCache = new Map<string, string>()

/** Real path of a workspace root, cached: the formatter resolves this once per file, not per render. */
function realRootOf(root: string): string {
  const hit = realRootCache.get(root)
  if (hit !== undefined) {
    // Refresh recency: re-insert so the LRU's first key is the oldest.
    realRootCache.delete(root)
    realRootCache.set(root, hit)
    return hit
  }
  const real = realpathSync(root)
  realRootCache.set(root, real)
  while (realRootCache.size > REAL_ROOT_CACHE_MAX_ENTRIES) {
    const oldest = realRootCache.keys().next().value
    if (oldest === undefined) break
    realRootCache.delete(oldest)
  }
  return real
}

/**
 * `(cwd, token)` → resolved href (or `null` for "not a linkable workspace file") and when the
 * answer was computed.
 *
 * Positive hits stay cached for the life of the entry: a file that rendered as a link keeps
 * its href, and the LRU bound keeps the map small. Negative answers get a short TTL instead
 * (audit LOW #3): an agent often names a file a moment before creating it, and caching the
 * miss forever left that span unlinked for the rest of the session. The TTL keeps a rapid
 * stream of renders (resizes, scrolls, clock ticks) from re-`stat`ing every prose token while
 * still letting the link appear within a few seconds of the file existing.
 */
const NEGATIVE_HREF_TTL_MS = 5_000
const fileHrefCache = new Map<string, { href: string | null; at: number }>()

/** The expensive half of {@link resolveFileHref}: confinement, real paths and the file check. */
function resolveFileHrefUncached(raw: string, cwd: string): string | undefined {
  // Whitespace and control bytes can never be part of a terminal hyperlink target.
  if (/[\s\x00-\x1f\x7f-\x9f]/.test(raw)) return undefined
  // `:42` / `:42:10` is an editor position, not part of the path (the hyperlink opens the file).
  const pathPart = raw.replace(/(?::\d+){1,2}$/, '')
  if (pathPart.length === 0) return undefined
  // A scheme (`https://…`, `file://…`) is a URL of its own, not a workspace path; a stray colon
  // anywhere else is not something a POSIX path in a transcript carries.
  if (pathPart.includes(':') || pathPart.includes('\\')) return undefined
  if (!pathPart.includes('/') || pathPart.endsWith('/')) return undefined
  const base = pathPart.slice(pathPart.lastIndexOf('/') + 1)
  // An extension is what separates a file (`App.tsx`, `notes.md`) from a directory or a word.
  if (!/\.[A-Za-z][A-Za-z0-9]*$/.test(base)) return undefined
  if (/^\.+$/.test(base)) return undefined
  const root = resolve(cwd)
  const candidate = isAbsolute(pathPart) ? resolve(pathPart) : resolve(root, pathPart)
  // Lexical confinement FIRST: an absolute path outside the workspace (or one climbing out
  // with `..`) is refused before any filesystem call, so a `/net/...` reference can never
  // touch an automounter and `/etc/passwd` never even gets stat'ed.
  if (!isInside(root, candidate)) return undefined
  try {
    const realRoot = realRootOf(root)
    const real = realpathSync(candidate)
    // A symlink inside the workspace may still point out of it: the real target must stay
    // inside the real workspace too.
    if (!isInside(realRoot, real)) return undefined
    // Regular files only: a directory called `foo.d` or a `.app` bundle is not a document.
    if (!statSync(real).isFile()) return undefined
    return pathToFileURL(real).href
  } catch {
    return undefined
  }
}

export function resolveFileHref(token: string, cwd: string | undefined): string | undefined {
  const raw = String(token ?? '').trim()
  if (raw.length === 0) return undefined
  // Every reference is resolved against the workspace: without one there is nothing to be
  // confined to, so nothing is linked.
  if (cwd === undefined || cwd.trim().length === 0) return undefined
  // Memoised per (workspace, token): every settled render asks about the same code spans, and
  // each uncached answer costs a `realpathSync` + `statSync` pair.
  const key = `${cwd}\u0000${raw}`
  const hit = fileHrefCache.get(key)
  if (hit !== undefined) {
    // A positive answer stands; a negative one only stands for the TTL, so a file the agent
    // has since created links on the next render after it (audit LOW #3). Expiry does not
    // refresh `at`: the TTL runs from when the miss was resolved.
    if (hit.href !== null || Date.now() - hit.at < NEGATIVE_HREF_TTL_MS) {
      // Refresh recency: re-insert so the LRU's first key is the oldest.
      fileHrefCache.delete(key)
      fileHrefCache.set(key, hit)
      return hit.href === null ? undefined : hit.href
    }
    fileHrefCache.delete(key)
  }
  const resolved = resolveFileHrefUncached(raw, cwd)
  fileHrefCache.set(key, { href: resolved ?? null, at: Date.now() })
  while (fileHrefCache.size > FILE_HREF_CACHE_MAX_ENTRIES) {
    const oldest = fileHrefCache.keys().next().value
    if (oldest === undefined) break
    fileHrefCache.delete(oldest)
  }
  return resolved
}

// ---- inline rendering ------------------------------------------------------------------------ //

/** The inherited inline style a nested token composes on top of. */
interface InlineStyle {
  color?: string
  bold?: boolean
  italic?: boolean
  strikethrough?: boolean
  underline?: boolean
}

function inlineToken(src: string): readonly Token[] {
  if (src.length === 0) return []
  try {
    // `Lexer.lexInline` honours the instance's extensions (the CJK strong pass) because it is
    // handed the instance's own defaults, and it never parses blocks, so a cell or heading
    // fragment that starts with `- ` or `#` stays inline text.
    return Lexer.lexInline(src, marked.defaults)
  } catch {
    return [{ type: 'text', raw: src, text: src }]
  }
}

/**
 * Render a fragment of inline markdown to styled spans. With `cwd`, a code span naming an
 * existing workspace file (`src/ui/App.tsx:42`) also carries a clickable `file://` `href`.
 */
export function inlineSpans(line: string, cwd?: string): Span[] {
  // Strip terminal escapes before the lexer: an escape sequence split across spans would
  // come out as `]8;;url` junk that still reads as text. A tab stays a tab here — the
  // wrapping layer (`wrapSpans`/`wrapParagraphs`) expands it before measuring a cell.
  return tokensToSpans(inlineToken(stripTerminalControls(line)), {}, cwd)
}

/**
 * Inline tokens to spans, composing the inherited style down the tree: `**bold**`,
 * `*italic*`, `~~strike~~`, `` `code` ``, links (accent + underline, with the target in a dim
 * suffix unless the label already is it), images, escapes, hard breaks and raw HTML.
 */
function tokensToSpans(tokens: readonly Token[] | undefined, style: InlineStyle = {}, cwd?: string): Span[] {
  if (tokens === undefined || tokens.length === 0) return []
  const out: Span[] = []
  for (const token of tokens) {
    switch (token.type) {
      case 'strong':
      case 'em':
      case 'del': {
        const patch: InlineStyle = token.type === 'strong'
          ? { bold: true }
          : token.type === 'em' ? { italic: true } : { strikethrough: true }
        const inner = styleWith(style, patch)
        const children = (token as Tokens.Strong).tokens
        if (Array.isArray(children) && children.length > 0) out.push(...tokensToSpans(children, inner, cwd))
        else out.push({ text: decodeEntities((token as Tokens.Strong).text ?? ''), ...inner })
        break
      }
      case 'codespan': {
        // marked already hands over the raw code text: `` `&lt;div&gt;` `` is a literal
        // `&lt;div&gt;`, not `<div>`, so a code span is never entity-decoded.
        const code = (token as Tokens.Codespan).text ?? ''
        // A code span naming an existing workspace file becomes a clickable link; the target
        // is structural (`Span.href`), so the text itself never carries escape bytes.
        const href = cwd === undefined ? undefined : resolveFileHref(code, cwd)
        out.push({
          text: code,
          ...styleWith(style, { color: 'code' }),
          ...(href === undefined ? {} : { href }),
        })
        break
      }
      case 'link': {
        const link = token as Tokens.Link
        const linkStyle = styleWith(style, { color: 'accent', underline: true })
        const label: Span[] = Array.isArray(link.tokens) && link.tokens.length > 0
          ? tokensToSpans(link.tokens, linkStyle, cwd)
          : [{ text: decodeEntities(link.text ?? ''), ...linkStyle }]
        const href = link.href ?? ''
        // The label carries the target structurally; `safeHref` drops a scheme the terminal
        // must never open (`javascript:`, `data:`) and anything with control bytes in it.
        const target = safeHref(href)
        out.push(...(target === undefined ? label : label.map(span => ({ ...span, href: target }))))
        // An autolink (`<https://x>`, `https://x`, `www.x`) already is its own target, and a
        // named link whose label is the URL does not need it twice either.
        if (link.autolink !== true && href.length > 0 && href !== plain(label)) {
          out.push({ text: ` (${href})`, dim: true })
        }
        break
      }
      case 'image': {
        const image = token as Tokens.Image
        const alt = decodeEntities((image.text ?? '').trim())
        const label = alt.length > 0 ? alt : (image.href ?? '')
        out.push({ text: `[image: ${label}]`, ...style, dim: true })
        break
      }
      case 'escape': {
        out.push({ text: decodeEntities((token as Tokens.Escape).text ?? ''), ...style })
        break
      }
      case 'br': {
        // A hard break: the newline splits the row inside `wrapParagraphs`. The two trailing
        // spaces (or backslash) that mark it are markup, not text.
        const last = out[out.length - 1]
        if (last !== undefined) last.text = last.text.replace(/[ \t]+$/, '')
        out.push({ text: '\n' })
        break
      }
      case 'html': {
        // Raw HTML the model wrote (`<T>`, `<br>`, a stray tag): keep it visible, never drop it.
        const html = token as Tokens.Tag
        out.push({ text: html.text ?? token.raw ?? '', ...style })
        break
      }
      case 'checkbox': {
        const checked = (token as Tokens.Checkbox).checked === true
        out.push({ text: checked ? '☑ ' : '☐ ', ...style, ...(checked ? { color: 'ok' } : {}) })
        break
      }
      case 'text': {
        const text = token as Tokens.Text
        if (Array.isArray(text.tokens) && text.tokens.length > 0) out.push(...tokensToSpans(text.tokens, style, cwd))
        // `raw`, not `text`: marked already turned a numeric reference (`&#10;`, `&#x1b;`)
        // into the live character in `text`, and `decodeEntities` must see the reference to
        // keep a control one literal. Every other inline construct is its own token, so the
        // raw text of a text token is exactly the source the model wrote.
        else out.push({ text: decodeEntities(text.raw ?? text.text ?? ''), ...style })
        break
      }
      default: {
        const generic = token as Token & { text?: string; tokens?: Token[] }
        if (Array.isArray(generic.tokens) && generic.tokens.length > 0) out.push(...tokensToSpans(generic.tokens, style, cwd))
        else if (typeof generic.text === 'string') out.push({ text: decodeEntities(generic.text), ...style })
        else if (typeof token.raw === 'string' && token.raw.length > 0) out.push({ text: decodeEntities(token.raw), ...style })
      }
    }
  }
  return mergeSpans(out)
}

function styleWith(style: InlineStyle, patch: InlineStyle): InlineStyle {
  return { ...style, ...patch }
}

/** Drop trailing (and leading) hard breaks so a paragraph never emits an empty last row. */
function trimEdgeNewlines(spans: Span[]): Span[] {
  const out = spans.map(span => ({ ...span }))
  while (out.length > 0) {
    const last = out[out.length - 1]!
    const trimmed = last.text.replace(/\n+$/, '')
    if (trimmed.length === 0) { out.pop(); continue }
    last.text = trimmed
    break
  }
  while (out.length > 0) {
    const first = out[0]!
    const trimmed = first.text.replace(/^\n+/, '')
    if (trimmed.length === 0) { out.shift(); continue }
    first.text = trimmed
    break
  }
  return out
}

/** Inline tokens wrapped to `width`, with hard breaks honoured. */
function inlineRows(tokens: readonly Token[] | undefined, width: number, style: InlineStyle = {}, cwd?: string): RenderedLine[] {
  const spans = trimEdgeNewlines(tokensToSpans(tokens, style, cwd))
  if (spans.length === 0) return []
  return wrapParagraphs(spans, width)
}

// ---- tables ---------------------------------------------------------------------------------- //

type TableAlign = 'left' | 'center' | 'right'

/** Split a Markdown table row on unescaped pipes outside inline code; outer border pipes are dropped. */
function splitTableRow(line: string): string[] {
  const trimmed = line.trim()
  const cells: string[] = []
  let current = ''
  let inCode = false
  for (let index = 0; index < trimmed.length; index++) {
    const ch = trimmed[index] ?? ''
    if (ch === '\\' && trimmed[index + 1] === '|') { current += '|'; index++; continue }
    if (ch === '`') { inCode = !inCode; current += ch; continue }
    if (ch === '|' && !inCode) { cells.push(current.trim()); current = ''; continue }
    current += ch
  }
  cells.push(current.trim())
  if (trimmed.startsWith('|')) cells.shift()
  if (trimmed.endsWith('|') && !trimmed.endsWith('\\|')) cells.pop()
  return cells
}

function tableAlignments(cells: string[]): TableAlign[] | undefined {
  const aligns: TableAlign[] = []
  for (const cell of cells) {
    const value = cell.trim()
    if (!/^:?-+:?$/.test(value)) return undefined
    const left = value.startsWith(':')
    const right = value.endsWith(':')
    aligns.push(left && right ? 'center' : right ? 'right' : 'left')
  }
  return aligns.length > 0 ? aligns : undefined
}

function padTableSpans(spans: Span[], width: number, align: TableAlign): Span[] {
  const pad = Math.max(0, width - cellWidth(plain(spans)))
  if (pad === 0) return spans
  if (align === 'right') return [{ text: ' '.repeat(pad) }, ...spans]
  if (align === 'center') {
    const left = Math.floor(pad / 2)
    const right = pad - left
    return [{ text: ' '.repeat(left) }, ...spans, ...(right > 0 ? [{ text: ' '.repeat(right) }] : [])]
  }
  return [...spans, { text: ' '.repeat(pad) }]
}

function tableColumnWidths(header: string[], aligns: TableAlign[], rows: string[][], width: number): number[] | undefined {
  const columns = header.length
  const gap = 3 // " │ "
  const available = width - (columns - 1) * gap
  if (available < columns * 4) return undefined
  const natural = new Array<number>(columns).fill(4)
  const consider = (cells: string[]): void => {
    for (let column = 0; column < columns; column++) {
      const cell = cells[column] ?? ''
      natural[column] = Math.max(natural[column] ?? 4, cellWidth(plain(inlineSpans(cell))))
    }
  }
  consider(header)
  for (const row of rows) consider(row)
  const totalNatural = natural.reduce((sum, value) => sum + value, 0)
  if (totalNatural <= available) return natural
  // Prefer a readable floor for each column (enough for short words/headers), then share the rest
  // in proportion to natural widths; fall back to a flat proportional floor for very narrow tables.
  const preferred = natural.map(value => Math.min(value, 14))
  const preferredTotal = preferred.reduce((sum, value) => sum + value, 0)
  let widths: number[]
  if (preferredTotal <= available) {
    widths = [...preferred]
    let remaining = available - preferredTotal
    const extra = natural.map((value, column) => Math.max(0, value - (widths[column] ?? 0)))
    const totalExtra = extra.reduce((sum, value) => sum + value, 0)
    if (totalExtra > 0) {
      for (let column = 0; column < columns; column++) {
        const add = Math.floor((extra[column] ?? 0) / totalExtra * remaining)
        widths[column] = (widths[column] ?? 0) + add
        remaining -= add
      }
      while (remaining > 0) {
        let pick = -1
        let best = 0
        for (let column = 0; column < columns; column++) {
          const capacity = (natural[column] ?? 0) - (widths[column] ?? 0)
          if (capacity > best) { best = capacity; pick = column }
        }
        if (pick < 0) break
        widths[pick] = (widths[pick] ?? 0) + 1
        remaining--
      }
    }
  } else {
    widths = natural.map(value => Math.max(4, Math.floor(value / totalNatural * available)))
  }
  let total = widths.reduce((sum, value) => sum + value, 0)
  while (total > available) {
    let widest = -1
    let size = 4
    for (let column = 0; column < columns; column++) {
      if ((widths[column] ?? 0) > size) { size = widths[column] ?? 0; widest = column }
    }
    if (widest < 0) break
    widths[widest] = (widths[widest] ?? 4) - 1
    total--
  }
  return total <= available ? widths : undefined
}

/** Word-aware wrapping for table cells; only over-long single words break by character. */
function wrapTableSpans(spans: Span[], width: number): RenderedLine[] {
  const words: Span[][] = []
  let word: Span[] = []
  for (const span of spans) {
    for (const ch of span.text) {
      if (/\s/.test(ch)) {
        if (word.length > 0) { words.push(mergeSpans(word)); word = [] }
      } else {
        word.push({ ...span, text: ch })
      }
    }
  }
  if (word.length > 0) words.push(mergeSpans(word))
  if (words.length === 0) return [{ spans: [] }]
  const lines: Span[][] = []
  let line: Span[] = []
  let used = 0
  const flush = (): void => { if (used > 0 || line.length > 0) { lines.push(mergeSpans(line)); line = []; used = 0 } }
  for (const current of words) {
    const length = cellWidth(plain(current))
    if (length > width) {
      flush()
      const pieces = wrapParagraphs(current, width).map(rendered => rendered.spans)
      for (let index = 0; index < pieces.length - 1; index++) lines.push(mergeSpans(pieces[index] ?? []))
      const last = pieces[pieces.length - 1] ?? []
      line = [...last]
      used = cellWidth(plain(last))
    } else if (used === 0) {
      line.push(...current)
      used = length
    } else if (used + 1 + length <= width) {
      line.push({ text: ' ' }, ...current)
      used += 1 + length
    } else {
      flush()
      line.push(...current)
      used = length
    }
  }
  flush()
  return (lines.length === 0 ? [[]] : lines).map(spans => ({ spans }))
}

function markdownTableLines(
  header: string[], aligns: TableAlign[], bodyRows: string[][], width: number, cwd?: string,
): RenderedLine[] | undefined {
  const columns = header.length
  const rows = bodyRows.map(row => Array.from({ length: columns }, (_, column) => row[column] ?? ''))
  const widths = tableColumnWidths(header, aligns, rows, width)
  if (widths === undefined) return undefined
  const out: RenderedLine[] = []
  const emitRow = (cells: string[], bold: boolean): void => {
    const wrapped = cells.map((cell, column) => {
      const spans = inlineSpans(cell, cwd)
      const styled = bold ? spans.map(span => ({ ...span, bold: true })) : spans
      const lines = wrapTableSpans(styled, widths[column] ?? 4)
      return lines.length === 0 ? [{ spans: [] }] : lines
    })
    const height = Math.max(1, ...wrapped.map(lines => lines.length))
    for (let line = 0; line < height; line++) {
      const spans: Span[] = []
      for (let column = 0; column < columns; column++) {
        if (column > 0) spans.push({ text: ' │ ', color: 'rule' })
        const cellLine = wrapped[column]?.[line]
        spans.push(...padTableSpans(cellLine?.spans ?? [], widths[column] ?? 4, aligns[column] ?? 'left'))
      }
      out.push({ spans: mergeSpans(spans) })
    }
  }
  // One thin muted rule across the table's own column widths, with `┼` at the column
  // dividers. The same row separates the header from the body and each logical body row
  // from the next, and the whole row is decoration (`decor` = its width), so a drag-copy
  // over the table skips it and yields the cells alone.
  const separator = (): RenderedLine => {
    const rule: string[] = []
    for (let column = 0; column < columns; column++) {
      if (column > 0) rule.push('─┼─')
      rule.push('─'.repeat(widths[column] ?? 4))
    }
    const text = rule.join('')
    return { spans: [{ text, color: 'rule' }], decor: cellWidth(text) }
  }
  emitRow(header, true)
  out.push(separator())
  // The separator goes after every physical row of the previous logical row, so a cell
  // that wraps onto several lines stays one visually grouped block. No rule follows the
  // final row: the table has no bottom frame.
  rows.forEach((row, index) => {
    if (index > 0) out.push(separator())
    emitRow(row, false)
  })
  return out
}

/**
 * A table too wide for its columns rendered vertically instead of as a table: each body
 * row becomes `Header: value` pairs, the value wrapped with a hanging indent, separated
 * by a short rule. Every row is word-wrapped inside `width`, so nothing overflows or
 * carries an embedded newline.
 */
function verticalTableLines(header: string[], bodyRows: string[][], width: number, cwd?: string): RenderedLine[] {
  const columns = header.length
  const out: RenderedLine[] = []
  const rule = '─'.repeat(Math.max(1, Math.min(width, 32)))
  const labelCap = Math.max(4, Math.min(16, Math.floor(width / 3)))
  bodyRows.forEach((raw, rowIndex) => {
    if (rowIndex > 0) out.push({ spans: [{ text: rule, color: 'rule', dim: true }], decor: cellWidth(rule) })
    for (let column = 0; column < columns; column++) {
      const name = (header[column] ?? '').trim() || `Column ${column + 1}`
      const label = fitText(`${name}: `, labelCap)
      const labelWidth = cellWidth(label)
      const valueWidth = Math.max(4, width - labelWidth)
      const wrapped = wrapTableSpans(inlineSpans(raw[column] ?? '', cwd), valueWidth)
      wrapped.forEach((line, lineIndex) => {
        if (lineIndex === 0) {
          out.push({ spans: mergeSpans([{ text: label, bold: true }, ...line.spans]) })
        } else {
          // The hanging indent is decoration, so a copy over the row reads as one value.
          out.push({
            spans: mergeSpans([{ text: ' '.repeat(labelWidth) }, ...line.spans]),
            decor: labelWidth,
            softWrap: true,
          })
        }
      })
    }
  })
  return out
}

/**
 * A table as (header, alignments, body rows) of raw cell source. The raw source is re-split
 * with our own splitter so a pipe inside `` `inline code` `` stays inside its cell (GFM's
 * tokenizer splits there); when the raw text no longer looks like a table, marked's own
 * cells are the fallback.
 */
function tableFromToken(token: Tokens.Table): { header: string[]; aligns: TableAlign[]; rows: string[][] } {
  const lines = token.raw.replace(/\n$/, '').split('\n')
  const headerRaw = lines[0]
  const delimiterRaw = lines[1]
  if (headerRaw !== undefined && delimiterRaw !== undefined) {
    const header = splitTableRow(headerRaw)
    const delimiter = splitTableRow(delimiterRaw)
    const aligns = header.length > 0 && delimiter.length === header.length ? tableAlignments(delimiter) : undefined
    if (aligns !== undefined) {
      const rows: string[][] = []
      for (let index = 2; index < lines.length; index++) {
        const line = lines[index] ?? ''
        if (line.trim().length === 0) continue
        rows.push(splitTableRow(line))
      }
      return { header, aligns, rows }
    }
  }
  return {
    header: token.header.map(cell => cell.text),
    aligns: token.align.map(align => align ?? 'left'),
    rows: token.rows.map(row => row.map(cell => cell.text)),
  }
}

// ---- code blocks ----------------------------------------------------------------------------- //

/** Narrowest terminal that still fits a `┌─ lang ──` code frame with a readable arm. */
const CODE_FRAME_MIN_WIDTH = 16
/** The frame's rule stops here on a wide terminal instead of running the whole way across. */
const CODE_FRAME_MAX_WIDTH = 64

/**
 * A code block's open-right frame: `┌─ lang ──────` in the rule colour, filled to the
 * narrower of the terminal and 64 cells. The whole row is decoration (`decor` = its
 * width), so copying a block yields the code alone.
 */
function codeFrameHeader(lang: string, width: number): RenderedLine[] {
  const label = lang.trim().length > 0 ? lang.trim() : 'code'
  const span = Math.max(4, Math.min(width, CODE_FRAME_MAX_WIDTH))
  const head = fitText(`┌─ ${label} `, span)
  const text = head + '─'.repeat(Math.max(0, span - cellWidth(head)))
  return [{ spans: [{ text, color: 'rule', dim: true }], decor: cellWidth(text) }]
}

/**
 * A code block's closing border: `└──────` in the rule colour, as wide as the `┌─ lang ─`
 * frame above it (the narrower of the terminal and 64 cells). The whole row is decoration
 * (`decor` = its width), so copying a block yields the code alone.
 */
function codeFrameFooter(width: number): RenderedLine[] {
  const span = Math.max(4, Math.min(width, CODE_FRAME_MAX_WIDTH))
  const text = `└${'─'.repeat(Math.max(0, span - 1))}`
  return [{ spans: [{ text, color: 'rule', dim: true }], decor: cellWidth(text) }]
}

/**
 * Whether a code token came from a fence that has not been closed yet — a still-streaming
 * fenced block, whose opener is its first line and whose closing fence has not arrived.
 * Indented code blocks carry no opener and are always whole.
 */
function fenceStillOpen(raw: string): boolean {
  const lines = raw.replace(/\n+$/, '').split('\n')
  const open = FENCE_MARK.exec(lines[0] ?? '')
  if (open === null) return false
  if (lines.length < 2) return true
  const marker = open[1] ?? ''
  const last = (lines[lines.length - 1] ?? '').trim()
  return !(last.length >= marker.length && last[0] === marker[0] && /^[`~]+$/.test(last))
}

/**
 * Fenced and indented code blocks behind the open-right frame (plain wrap below 16 cells).
 * The body spans come from `highlightCodeBlock` (keywords, strings, numbers, comments by
 * palette role; plaintext fences stay `code`, unknown languages keep the default colour),
 * while the frame and the rail stay ours — the rail is decoration (`decor: 2`), so a
 * drag-copy over the block still yields pure code.
 */
function renderCodeBlock(token: Tokens.Code, width: number): RenderedLine[] {
  const lang = (token.lang ?? '').trim()
  const framed = width >= CODE_FRAME_MIN_WIDTH
  const highlighted = highlightCodeBlock(token.text, lang)
  const out: RenderedLine[] = []
  if (framed) out.push(...codeFrameHeader(lang, width))
  const body = token.text.length > 0 ? token.text.split('\n') : []
  for (let index = 0; index < body.length; index += 1) {
    const raw = body[index] ?? ''
    const spans = highlighted[index] ?? []
    if (!framed) {
      // Below the frame's minimum width the rail would leave no room for the code itself.
      out.push(...wrapParagraphs(spans.length > 0 ? spans : [{ text: ' ' }], width))
      continue
    }
    // An empty line inside the fence still shows the rail; wrapped rows keep `softWrap`.
    const wrapped = raw.length === 0 || spans.length === 0
      ? [{ spans: [] as Span[] }]
      : wrapParagraphs(spans, Math.max(4, width - 2))
    for (const row of wrapped) {
      out.push({
        spans: mergeSpans([{ text: '│ ', color: 'rule' }, ...row.spans]),
        decor: 2,
        ...(row.softWrap === true ? { softWrap: true } : {}),
      })
    }
  }
  // Close the frame under the last row of the block. A still-streaming fence has no
  // closing fence yet, so its bottom border waits until the fence actually ends.
  if (framed && !fenceStillOpen(token.raw ?? '')) out.push(...codeFrameFooter(width))
  return out
}

// ---- block prefixes (list indents, quote bars) ----------------------------------------------- //

/** What is printed before every row of a block: its span text and width (all decoration). */
interface Prefix {
  spans: Span[]
  width: number
}

/** The blockquote rail: two cells of left-quarter block, decoration for a drag-copy. */
const QUOTE_BAR = '▎ '
const QUOTE_BAR_WIDTH = 2

/** Print `prefix` before every row, folding its width into the row's `decor`. */
function applyPrefix(rows: RenderedLine[], prefix: Prefix): RenderedLine[] {
  if (prefix.width === 0) return rows
  return rows.map(row => ({
    spans: mergeSpans([...prefix.spans.map(span => ({ ...span })), ...row.spans]),
    decor: prefix.width + (row.decor ?? 0),
    ...(row.softWrap === true ? { softWrap: true } : {}),
  }))
}

// ---- block rendering ------------------------------------------------------------------------- //

/** Render each block in `tokens` at `width` and append its rows to `out`. */
function renderBlocks(tokens: readonly Token[], width: number, quoteDepth: number, out: RenderedLine[], cwd?: string): void {
  for (const token of tokens) {
    for (const row of renderBlock(token, width, quoteDepth, cwd)) out.push(row)
  }
}

function listMarker(list: Tokens.List, item: Tokens.ListItem, ordinal: number): { spans: Span[]; width: number } {
  if (item.task === true) {
    const checked = item.checked === true
    const text = checked ? '☑ ' : '☐ '
    return { spans: [{ text, ...(checked ? { color: 'ok' } : {}) }], width: cellWidth(text) }
  }
  const text = list.ordered ? `${ordinal}. ` : '- '
  return { spans: [{ text }], width: cellWidth(text) }
}

/**
 * A list: bullets (`- `), ordered numbers (honouring the list's start), and GFM task-list
 * checkboxes (`☐ ` / `☑ `). Each item's body hangs off its marker — the marker's width is
 * decoration, so a copy over the list yields its text alone — and nested blocks (a sublist,
 * a paragraph, a code fence, a quote) indent under it.
 */
function renderList(token: Tokens.List, width: number, cwd?: string): RenderedLine[] {
  const out: RenderedLine[] = []
  const start = typeof token.start === 'number' && Number.isFinite(token.start) ? token.start : 1
  token.items.forEach((item, index) => {
    const marker = listMarker(token, item, start + index)
    // marked puts a `checkbox` token first inside a task item; the marker above replaces it.
    const children = item.tokens.filter(child => child.type !== 'checkbox')
    const rows: RenderedLine[] = []
    renderBlocks(children, Math.max(4, width - marker.width), 0, rows, cwd)
    const kept = trimBlankRows(rows)
    if (kept.length === 0) {
      out.push({ spans: mergeSpans(marker.spans.map(span => ({ ...span }))) })
      return
    }
    kept.forEach((row, rowIndex) => {
      const lead = rowIndex === 0 ? marker.spans : [{ text: ' '.repeat(marker.width) }]
      out.push({
        spans: mergeSpans([...lead.map(span => ({ ...span })), ...row.spans]),
        decor: marker.width + (row.decor ?? 0),
        ...(row.softWrap === true ? { softWrap: true } : {}),
      })
    })
  })
  return out
}

function renderBlockquote(token: Tokens.Blockquote, width: number, quoteDepth: number, cwd?: string): RenderedLine[] {
  const depth = quoteDepth + 1
  const inner: RenderedLine[] = []
  renderBlocks(token.tokens, Math.max(4, width - QUOTE_BAR_WIDTH), depth, inner, cwd)
  // Quoted prose reads as quoted prose: italic throughout, dimmed only in deeper nesting, so
  // inline code and bold inside the quote keep their own styling.
  const styled = inner.map(row => ({
    ...row,
    spans: row.spans.map(span => ({ ...span, italic: true, ...(depth > 1 ? { dim: true } : {}) })),
  }))
  return applyPrefix(styled, {
    spans: [{ text: QUOTE_BAR, color: 'rule', ...(depth > 1 ? { dim: true } : {}) }],
    width: QUOTE_BAR_WIDTH,
  })
}

function renderBlock(token: Token, width: number, quoteDepth: number, cwd?: string): RenderedLine[] {
  switch (token.type) {
    case 'space':
      return [{ spans: [] }]
    case 'paragraph':
      return inlineRows((token as Tokens.Paragraph).tokens, width, {}, cwd)
    case 'heading': {
      const heading = token as Tokens.Heading
      const style: InlineStyle = { bold: true, ...(heading.depth === 1 ? { italic: true, underline: true } : {}) }
      return inlineRows(heading.tokens, width, style, cwd)
    }
    case 'blockquote':
      return renderBlockquote(token as Tokens.Blockquote, width, quoteDepth, cwd)
    case 'list':
      return renderList(token as Tokens.List, width, cwd)
    case 'code':
      return renderCodeBlock(token as Tokens.Code, width)
    case 'table': {
      const table = tableFromToken(token as Tokens.Table)
      // Too narrow for the columns: fall back to a vertical key/value list rather than
      // spilling raw `| a | b |` rows across the transcript.
      return markdownTableLines(table.header, table.aligns, table.rows, width, cwd)
        ?? verticalTableLines(table.header, table.rows, width, cwd)
    }
    case 'hr': {
      const rule = '─'.repeat(Math.max(3, Math.min(width, 24)))
      return [{ spans: [{ text: rule, color: 'rule' }], decor: cellWidth(rule) }]
    }
    case 'html': {
      // A raw HTML block the model wrote: show it as text rather than silently dropping it.
      const raw = ((token as Tokens.HTML).text ?? token.raw ?? '').replace(/\n$/, '')
      return raw.length === 0 ? [] : wrapParagraphs([{ text: raw }], width)
    }
    case 'def':
      return []
    case 'checkbox':
      return []
    case 'text': {
      // A block-level text token (a tight list item, a task-list line): its `tokens` hold the
      // inline run, and an older/flatter one only carries `text`.
      const text = token as Tokens.Text
      if (Array.isArray(text.tokens) && text.tokens.length > 0) return inlineRows(text.tokens, width, {}, cwd)
      const raw = text.text ?? ''
      return raw.trim().length === 0 ? [] : wrapParagraphs([{ text: decodeEntities(raw) }], width)
    }
    default: {
      const generic = token as Token & { text?: string; tokens?: Token[] }
      if (Array.isArray(generic.tokens) && generic.tokens.length > 0) return inlineRows(generic.tokens, width, {}, cwd)
      const raw = (typeof generic.text === 'string' ? generic.text : undefined) ?? token.raw ?? ''
      return raw.trim().length === 0 ? [] : wrapParagraphs([{ text: decodeEntities(raw) }], width)
    }
  }
}

/**
 * Last line of defence for the fullscreen row invariant: a row still wider than the terminal
 * (a deeply nested quote whose bars outgrow the width, an unbreakable run of wide chars) is
 * cut to the cell width instead of being allowed to wrap into a second screen row. The cut is
 * span-aware, so the surviving text keeps its styling.
 */
function fitRow(row: RenderedLine, width: number): RenderedLine {
  const spans: Span[] = []
  let used = 0
  for (const span of row.spans) {
    let text = ''
    for (const ch of span.text) {
      const chWidth = cellWidth(ch)
      if (used + chWidth > width) break
      text += ch
      used += chWidth
    }
    if (text.length > 0) spans.push({ ...span, text })
    if (used >= width) break
  }
  const kept = mergeSpans(spans)
  return {
    ...row,
    spans: kept,
    ...(row.decor === undefined ? {} : { decor: Math.min(row.decor, used) }),
  }
}

/** Drop leading and trailing blank rows (blocks emit spacing, the transcript does not need its edges). */
function trimBlankRows(rows: RenderedLine[]): RenderedLine[] {
  let start = 0
  let end = rows.length
  const blank = (row: RenderedLine | undefined): boolean => row === undefined || plain(row.spans).trim().length === 0
  while (start < end && blank(rows[start])) start++
  while (end > start && blank(rows[end - 1])) end--
  return rows.slice(start, end)
}

/** Options for {@link markdownLines}. */
export interface MarkdownOptions {
  /** Set false while streaming: a growing tail would only churn the lexer cache. Default true. */
  cache?: boolean
  /**
   * The session's working directory. When set, inline code naming an existing file
   * (`src/ui/App.tsx:42`) carries a clickable `file://` `href`; without it those stay plain.
   */
  cwd?: string
}

/**
 * Markdown to styled rows, each strictly one terminal row (`!text.includes('\n')`,
 * `cellWidth <= width`). Plain prose takes a fast path that skips the parser entirely.
 */
export function markdownLines(text: string, width: number, options: MarkdownOptions = {}): RenderedLine[] {
  const w = Math.max(4, Math.floor(Number.isFinite(width) ? width : 4))
  // Terminal-safe before the lexer runs: an escape sequence stripped afterwards could have
  // been split across two spans (an OSC 8 link becomes `]8;;url` junk that still reads as
  // text). A lone `\r` becomes a line break here too. Tabs are deliberately kept verbatim
  // for the lexer: CommonMark reads a leading `\t` as a four-column indent (an indented code
  // block, a nested list), so expanding them first would change the parse. They are
  // expanded once the spans are rendered, in the wrapping layer that measures cells.
  const source = stripTerminalControls(text)
  if (source.trim().length === 0) return []
  if (looksPlain(source)) {
    // Plain prose still honours a hard break's two trailing spaces: they are markup, not text
    // (there is no fenced code here, so trimming them cannot alter code).
    const plainText = source.replace(/[ \t]+\n/g, '\n').replace(/[ \t]+$/, '')
    return trimBlankRows(wrapParagraphs([{ text: plainText }], w))
  }
  const tokens = options.cache === false ? marked.lexer(source) : lexBlocks(source)
  const out: RenderedLine[] = []
  // Uncached frames are the growing streaming tail: they re-render on every delta, so they
  // must not probe the filesystem (stat/realpath per code span). Only settled, cached blocks
  // get clickable file links.
  renderBlocks(tokens, w, 0, out, options.cache === false ? undefined : options.cwd)
  return trimBlankRows(out).map(row => (cellWidth(plain(row.spans)) <= w ? row : fitRow(row, w)))
}

// ---- streaming ------------------------------------------------------------------------------ //

/** A fence opener/closer: up to three leading spaces, then three or more backticks or tildes. */
const FENCE_MARK = /^ {0,3}(`{3,}|~{3,})/

/** Why a blank line is not a safe streaming boundary: the next block continues the current one. */
const INDENTED_LINE = /^[ \t]/
const QUOTE_LINE = /^ {0,3}>/

/**
 * Where a still-streaming answer can be cut in two without changing how either half renders:
 * `prefix` is everything before the last blank line that sits outside a fenced code block,
 * `tail` is what is still growing. The prefix is stable from token to token, so its lexer
 * cache entry hits and only the tail is re-lexed; the tail is never cached (it would thrash).
 *
 * Only blank lines are candidates, because those are where a block token really ends: a cut
 * mid-paragraph, mid-fence, mid-table or before an indented continuation would change the
 * parse. A blank line inside a quote chain stays with the quote (both sides carry `>`), and a
 * blank line followed by indented text (a nested list paragraph, an indented code block) is
 * left to the tail.
 */
export function splitStreamingMarkdown(source: string): { prefix: string; tail: string } {
  const lines = source.split('\n')
  let fence: string | undefined
  let splitAt = -1
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? ''
    const mark = FENCE_MARK.exec(line)
    if (mark !== null) {
      const marker = mark[1] ?? ''
      if (fence === undefined) {
        fence = marker
      } else if (marker[0] === fence[0] && marker.length >= fence.length && line.trim() === marker) {
        fence = undefined
      }
      continue
    }
    if (fence !== undefined || line.trim().length > 0) continue
    // A blank line outside a fence. Find the block that follows it.
    let next = index + 1
    while (next < lines.length && (lines[next] ?? '').trim().length === 0) next += 1
    if (next >= lines.length) continue
    const following = lines[next] ?? ''
    if (INDENTED_LINE.test(following)) continue
    let previous = index - 1
    while (previous >= 0 && (lines[previous] ?? '').trim().length === 0) previous -= 1
    if (previous >= 0 && QUOTE_LINE.test(lines[previous] ?? '') && QUOTE_LINE.test(following)) continue
    splitAt = next
  }
  if (splitAt <= 0) return { prefix: '', tail: source }
  // The blank line that marks the boundary belongs to neither side: each render trims its own
  // edge blanks, and the join puts one blank row back.
  return {
    prefix: lines.slice(0, splitAt).join('\n').replace(/\n+$/, ''),
    tail: lines.slice(splitAt).join('\n').replace(/^\n+/, ''),
  }
}

/**
 * Markdown for an answer that is still being written. The completed prefix renders through the
 * ordinary cached path and the growing tail re-lexes uncached, with the blank row that a
 * single-shot render would have put between the two blocks put back in.
 */
export function streamingMarkdownLines(text: string, width: number, options: MarkdownOptions = {}): RenderedLine[] {
  // Same pre-lex strip as `markdownLines`: escapes gone, lone `\r` broken, tabs verbatim for
  // the block parser (they are expanded when the spans wrap).
  const source = stripTerminalControls(text)
  if (source.trim().length === 0) return []
  const { prefix, tail } = splitStreamingMarkdown(source)
  const rows: RenderedLine[] = []
  if (prefix.trim().length > 0) rows.push(...markdownLines(prefix, width, options))
  if (tail.trim().length > 0) {
    const tailRows = markdownLines(tail, width, { ...options, cache: false })
    // The split was taken at a blank line, so a one-shot render would have a blank row there.
    if (rows.length > 0 && tailRows.length > 0) rows.push({ spans: [] })
    rows.push(...tailRows)
  }
  return rows
}
