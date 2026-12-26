/**
 * Pure span/text primitives for the UI layer: the row types every renderer emits, and the
 * terminal-cell measurement, wrapping and sanitization helpers they are built from.
 *
 * This module is the bottom of the UI dependency graph on purpose. `markdown.ts` and
 * `highlight.ts` render rows with these helpers, and `lines.ts` re-exports everything so
 * existing importers are unchanged — if those primitives lived in `lines.ts`, the
 * renderer, the markdown grammar and the highlighter would import each other in a cycle.
 * It imports nothing from `./lines.js`, `./markdown.js`, `./highlight.js`, `./chrome.js`,
 * `./controller.js` or `../profiles/`.
 */

export interface Span {
  text: string
  color?: string
  bg?: string
  bold?: boolean
  dim?: boolean
  italic?: boolean
  underline?: boolean
  inverse?: boolean
  strikethrough?: boolean
  /**
   * A hyperlink target carried **structurally**: the text is never rewritten with OSC 8
   * bytes here. `sanitizeRow` validates it through {@link safeHref} (dropping anything
   * unsafe) and the paint layer wraps the span in `formatOsc8` only when the terminal
   * supports links — so `plain()` and copied text stay escape-free.
   */
  href?: string
  /**
   * Marks a span as one of the approval modal's warning rows (a producer's explicit mark,
   * never inferred from the text): a preview row carrying it is hoisted above the payload
   * by `chrome.ts`, so a command line that happens to read `⚠ command truncated …` stays
   * ordinary payload instead of being mistaken for a warning.
   */
  warning?: 'truncated' | 'control'
}

export type ClickTarget =
  | { kind: 'reasoning'; id: number; expanded: boolean }
  | { kind: 'tool'; key: string; expanded: boolean }
  | { kind: 'turn'; id: number; expanded: boolean }
  | { kind: 'tail' }

export interface RenderedLine {
  spans: Span[]
  /** What a click on this row does (pi-style MouseRegion targets on thinking and tool blocks). */
  click?: ClickTarget
  /** Optional [start, end) cell columns where the click target is active; the whole row when absent. */
  clickCols?: readonly [number, number]
  /**
   * Leading cells of decoration (the ` │    ` / ` ├─ ` gutter, a ` › ` prompt mark): mouse
   * selection and copy skip them, so a drag over an indented block yields its text alone.
   * A row whose whole width is decoration (a bare ` │` spacer) contributes an empty line.
   */
  decor?: number
  /**
   * True when this row is a continuation of the row above: the same logical line, wrapped
   * to the terminal width by `wrapSpans`, not a hard break. Copying across such a pair
   * joins them back into one line instead of inserting a newline mid-sentence.
   */
  softWrap?: boolean
  /**
   * The absolute choice this row stands for in a popup list (the `/` menu, the `@` file
   * popup): its index into the match array the rows were drawn from. Absent on rows that
   * are not selectable — a pagination footer (`3 of 24 · ↑↓ for more`) or a spacer — so a
   * mouse hit-test can read which rows are choices instead of recomputing row arithmetic,
   * which drifts whenever a block above the list changes height (the queue strip, a hint).
   */
  selectable?: number
}

export interface FoldOverrides {
  reasoning?: ReadonlyMap<number, boolean>
  tools?: ReadonlyMap<string, boolean>
  /** User prompt id -> whether its agent response is shown (default true). */
  turns?: ReadonlyMap<number, boolean>
}

// ---- terminal sanitization -------------------------------------------------------------------------------------- //
//
// Everything a row prints came from somewhere else: a model's answer, a tool's output, a
// file's bytes, a session log. Any of those can carry terminal control sequences, so a row
// is filtered before Ink ever sees it — otherwise a tool result could move the cursor,
// recolour the screen, or (with OSC 8) draw a hyperlink that is not there.
const ANSI_OSC = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g
const ANSI_STRING = /\x1b[PX^_][\s\S]*?(?:\x1b\\|\x07)/g
const ANSI_CSI = /\x1b\[[0-9;?]*[ -/]*[@-~]/g
const ANSI_TWO_BYTE = /\x1b[@-Z\\-_]/g
/** C0/C1 controls that survive the sequence strips: everything except `\n` and `\t`. */
const CONTROL_CHARS = /[\x00-\x08\x0b-\x1f\x7f-\x9f]/g
/** Any control byte: a string with none of them is already terminal-safe (fast path). */
const ANY_CONTROL = /[\x00-\x1f\x7f-\x9f]/
/** A carriage return: `\r\n` and a lone `\r` are both line breaks. */
const CARRIAGE_RETURN = /\r\n?/g
/**
 * Unicode bidi override / isolate controls (LRE/RLE/PDF/LRO/RLO and the isolates). They are
 * invisible but reorder how a row reads (`evil\u202Egnp.exe` paints as `evil exe.png`), so a
 * model reply or tool output must never carry one to the terminal.
 */
const BIDI_CONTROL = /[\u202a-\u202e\u2066-\u2069]/
const BIDI_CONTROLS = /[\u202a-\u202e\u2066-\u2069]/g

/**
 * Terminal-unsafe text with its control bytes removed: CSI, OSC, DCS/APC/PM/SOS and stray
 * two-byte escapes go, `\r\n` and a lone `\r` both become a line break (`\n`) — a CR is a
 * line break in tool output and prompts, not a character to glue two words together with —
 * and the remaining C0/C1 controls are dropped.
 *
 * `\t` and `\n` are kept: a tab is the wrapping layer's to expand (a tab-indented code block
 * stays a block until it is rendered), and line structure belongs to whoever splits the text.
 */
export function stripTerminalControls(text: string): string {
  if (text.length === 0 || !ANY_CONTROL.test(text)) return text
  return text
    .replace(ANSI_OSC, '')
    .replace(ANSI_STRING, '')
    .replace(ANSI_CSI, '')
    .replace(ANSI_TWO_BYTE, '')
    .replace(CARRIAGE_RETURN, '\n')
    .replace(CONTROL_CHARS, '')
}

/**
 * Plain terminal-safe text: `stripTerminalControls` plus tabs expanded to two spaces (a tab
 * would jump to the next 8-cell stop and overflow a row). `\n` is kept — line structure
 * belongs to the wrapping layer, which splits on it.
 */
export function sanitizeTerminalText(text: string): string {
  const stripped = stripTerminalControls(text)
  const spaced = stripped.includes('\t') ? stripped.replace(/\t/g, '  ') : stripped
  // Bidi overrides are non-ASCII, so the printable-ASCII fast path never has to test for
  // them: this guard is a no-op on ordinary rows and keeps the painted order honest.
  return BIDI_CONTROL.test(spaced) ? spaced.replace(BIDI_CONTROLS, '') : spaced
}

// ---- hyperlinks (structural targets, emitted only at paint time) --------------------------------------------------- //
//
// OSC 8 writes its target URL verbatim between `\x1b]8;;` and BEL, so a target that could
// carry an escape byte or a scheme the terminal would open blindly (javascript:, data:, a
// relative path) is never allowed near the terminal. Spans carry the target as data; the
// paint layer emits the sequence, after every sanitization pass has run.

/** Schemes a hyperlink may target: the web and local files. */
const SAFE_HREF_PROTOCOLS: ReadonlySet<string> = new Set(['http:', 'https:', 'file:'])
/** Any control byte: an OSC 8 payload must never smuggle one into the escape stream. */
const HREF_CONTROL = /[\x00-\x1f\x7f-\x9f]/
/** Any whitespace: an href is a single token, never a phrase. */
const HREF_WHITESPACE = /\s/
/** Longest hyperlink target that may be emitted: an OSC 8 sequence has to stay bounded. */
const HREF_MAX_LENGTH = 2048

/**
 * Validate a hyperlink target. Returns the **canonical** `url.href` — the WHATWG serializer's
 * ASCII, percent-encoded form, so a bidi override, zero-width space or raw non-ASCII in the
 * input can never reach the OSC 8 payload verbatim — when the target has no control
 * characters or whitespace, parses as a URL, uses `http:`, `https:` or `file:`, and fits in
 * {@link HREF_MAX_LENGTH} characters; anything else is `undefined`, so the span paints as
 * plain text.
 */
export function safeHref(raw: string | undefined): string | undefined {
  if (typeof raw !== 'string') return undefined
  const trimmed = raw.trim()
  if (trimmed.length === 0) return undefined
  if (HREF_CONTROL.test(trimmed) || HREF_WHITESPACE.test(trimmed)) return undefined
  let url: URL
  try {
    url = new URL(trimmed)
  } catch {
    return undefined
  }
  if (!SAFE_HREF_PROTOCOLS.has(url.protocol)) return undefined
  const canonical = url.href
  return canonical.length > HREF_MAX_LENGTH ? undefined : canonical
}

/** Terminal programs known to open OSC 8 hyperlinks (lowercased `TERM_PROGRAM` values). */
const OSC8_TERM_PROGRAMS: ReadonlySet<string> = new Set([
  'ghostty', 'kitty', 'wezterm', 'iterm.app', 'vscode', 'orca', 'alacritty', 'rio', 'hyper', 'tabby', 'foot', 'konsole',
])

/**
 * Whether the terminal should be sent OSC 8 hyperlinks at all. `DSH_TUI_HYPERLINKS=0|1`
 * overrides every heuristic; otherwise a non-TTY, a dumb terminal and Apple's Terminal
 * (which renders OSC 8 as garbage) are out, and the known OSC 8 emulators plus the
 * conventional env markers (`WT_SESSION`, modern VTE, kitty/ghostty/wezterm, truecolor
 * `COLORTERM`) are in. Anything unrecognized stays plain text.
 */
export function hyperlinksSupported(env: NodeJS.ProcessEnv = process.env, isTTY: boolean = process.stdout.isTTY === true): boolean {
  if (env.DSH_TUI_HYPERLINKS === '0') return false
  if (env.DSH_TUI_HYPERLINKS === '1') return true
  if (!isTTY || env.TERM === 'dumb') return false
  const program = (env.TERM_PROGRAM ?? '').trim().toLowerCase()
  if (program === 'apple_terminal') return false
  if (OSC8_TERM_PROGRAMS.has(program)) return true
  const vte = Number.parseInt(env.VTE_VERSION ?? '', 10)
  if (!Number.isNaN(vte) && vte >= 5000) return true
  if ((env.WT_SESSION ?? '').length > 0) return true
  if ((env.KITTY_WINDOW_ID ?? '').length > 0) return true
  if ((env.GHOSTTY_RESOURCES_DIR ?? '').length > 0) return true
  if ((env.WEZTERM_EXECUTABLE ?? '').length > 0) return true
  const colorterm = (env.COLORTERM ?? '').trim().toLowerCase()
  return colorterm === 'truecolor' || colorterm === '24bit'
}

/** Wrap text in an OSC 8 hyperlink pair (BEL-terminated). Call only after sanitization. */
export function formatOsc8(text: string, href: string): string {
  return `\x1b]8;;${href}\x07${text}\x1b]8;;\x07`
}

// ---- text measurement (terminal cells; grapheme clusters, matching Ink's string-width) --------------------------- //
/**
 * Nonspacing (`\p{Mn}`) and enclosing (`\p{Me}`) marks take no cell of their own — they ride
 * with the glyph before them. A **spacing** mark (`\p{Mc}`, e.g. Devanagari `ा`, `ि`, `ी`)
 * is drawn in its own cell, so it must not be zeroed: Ink's `string-width` counts it, and
 * zeroing it made Indic text overflow every row it was measured into.
 */
const COMBINING_MARK = /[\p{Mn}\p{Me}]/u
/** A spacing mark: attaches to its base but occupies a cell of its own (Ink counts it). */
const SPACING_MARK = /\p{Mc}/u
/** Code points a terminal draws as an emoji glyph by default (✅ ❌ ⚡ ⭐ …), two cells wide. */
const EMOJI_PRESENTATION = /\p{Emoji_Presentation}/u
/** A keycap sequence: its base digit/symbol, an optional VS16, and U+20E3. */
const KEYCAP_SEQUENCE = /[0-9#*]\uFE0F?\u20E3/
/** A regional-indicator pair — a flag (`🇺🇸`). */
const REGIONAL_INDICATOR_PAIR = /[\u{1F1E6}-\u{1F1FF}]{2}/u
const VARIATION_SELECTOR_TEXT = '\uFE0E'
const VARIATION_SELECTOR_EMOJI = '\uFE0F'
const ZERO_WIDTH_JOINER = '\u200D'
/** Printable ASCII (0x20–0x7E): one cell per character, no segmenter or glyph table needed. */
const PRINTABLE_ASCII = /^[\x20-\x7e]*$/
/**
 * One UTF-16 code unit that is always exactly one terminal cell on its own and never
 * combines with a neighbour: printable ASCII plus the single-width UI glyphs this TUI draws
 * (box drawing, block elements, braille, `·` `…` `›` and the `▸ ▾ ◇ ● ✓ ✗` markers).
 *
 * Every code point in this set was verified to measure 1 cell under Ink's `string-width`
 * (v8 and v4) and under {@link graphemeWidth}, so a string built only from these units is
 * `text.length` cells wide and {@link cellWidth} answers it with one char-code scan. Anything
 * outside the set — combining marks, variation selectors, ZWJ, keycaps, flags, CJK/fullwidth
 * forms, surrogates — drops straight to the grapheme segmenter, so a cluster is never split
 * or miscounted by the fast scan.
 */
function isSingleCellCodeUnit(code: number): boolean {
  if (code >= 0x20 && code <= 0x7e) return true
  if (code >= 0x2500 && code <= 0x259f) return true // box drawing (2500–257f) + block elements (2580–259f)
  if (code >= 0x2800 && code <= 0x28ff) return true // braille patterns
  return code === 0x00b7 // ·
    || code === 0x2026 // …
    || code === 0x203a // ›
    || code === 0x25b8 // ▸
    || code === 0x25be // ▾
    || code === 0x25c7 // ◇
    || code === 0x25cf // ●
    || code === 0x2713 // ✓
    || code === 0x2717 // ✗
}
/** Grapheme clusters: the same segmentation Ink's `string-width` uses to measure a terminal row. */
const graphemeSegmenter = new Intl.Segmenter('en', { granularity: 'grapheme' })

/**
 * Whether one code point takes no cell of its own: controls, zero-width spaces/joiners,
 * variation selectors and combining marks (they attach to the glyph before them).
 */
function isZeroWidthCodePoint(code: number, ch: string): boolean {
  if (code < 0x20 || (code >= 0x7f && code <= 0x9f)) return true
  if (code === 0x200b || (code >= 0x200c && code <= 0x200f) || code === 0x2060 || code === 0xfeff) return true
  if ((code >= 0xfe00 && code <= 0xfe0f) || (code >= 0xe0100 && code <= 0xe01ef)) return true
  if (code >= 0x300 && COMBINING_MARK.test(ch)) return true
  return false
}

/** Whether a base code point is East Asian Wide / Fullwidth (CJK, Hangul, fullwidth forms). */
function isWideCodePoint(code: number): boolean {
  return code >= 0x1100 && (
    code <= 0x115f || code === 0x2329 || code === 0x232a ||
    (code >= 0x2e80 && code <= 0xa4cf) || (code >= 0xac00 && code <= 0xd7a3) ||
    (code >= 0xf900 && code <= 0xfaff) || (code >= 0xfe30 && code <= 0xfe6f) ||
    (code >= 0xff00 && code <= 0xff60) || (code >= 0xffe0 && code <= 0xffe6) ||
    (code >= 0x1f000 && code <= 0x1faff) || (code >= 0x20000 && code <= 0x3fffd)
  )
}

/**
 * Cells the code points *after* a cluster's base scalar add: Ink's `string-width` gives every
 * trailing spacing mark (`\p{Mc}` — Devanagari `ा`, `ि`, `ी`, `ः`, …) and every
 * fullwidth/halfwidth form its own East Asian Width. A cluster like `हि` is therefore two
 * cells (the consonant plus its spacing vowel sign), not one: measuring only the base scalar
 * undercounted every Indic row the way zeroing the mark did.
 */
function trailingSpacingWidth(rest: string): number {
  let extra = 0
  for (const ch of rest) {
    const code = ch.codePointAt(0) ?? 0
    if (SPACING_MARK.test(ch) || (code >= 0xff00 && code <= 0xffef)) {
      extra += isWideCodePoint(code) ? 2 : 1
    }
  }
  return extra
}

/**
 * Terminal cells one **grapheme cluster** occupies, matching Ink's `string-width` (which is
 * what actually decides whether a row overflows):
 *
 * - a cluster with no visible code point (controls, lone nonspacing/enclosing marks) is 0;
 * - a keycap (`1️⃣`, `#️⃣`), a regional-indicator flag (`🇺🇸`), or a cluster carrying VS16
 *   (`❤️` `✔️` `☀️` `▶️`), a ZWJ (`👨‍👩‍👧‍👦`), or an emoji-by-default base (`👍🏽`) is 2;
 * - a cluster carrying VS15 (text presentation) is 1;
 * - otherwise the base code point decides — East Asian Wide / Fullwidth is 2, anything else
 *   (including a bare `⚠`, which has no emoji presentation by default) is 1 — and every
 *   trailing spacing mark (`\p{Mc}`) or fullwidth/halfwidth form adds its own cells.
 */
export function graphemeWidth(segment: string): number {
  if (segment.length === 0) return 0
  // Fast path: a single printable-ASCII code unit is one cell. A lone ASCII unit carries no
  // variation selector, ZWJ, keycap or wide base, so none of the cluster rules below apply.
  if (segment.length === 1) {
    const only = segment.charCodeAt(0)
    if (only >= 0x20 && only <= 0x7e) return 1
  }
  let baseCode = -1
  let rest = ''
  {
    const chars = [...segment]
    for (let index = 0; index < chars.length; index += 1) {
      const ch = chars[index] ?? ''
      const code = ch.codePointAt(0) ?? 0
      if (isZeroWidthCodePoint(code, ch)) continue
      baseCode = code
      rest = chars.slice(index + 1).join('')
      break
    }
  }
  if (baseCode === -1) return 0
  if (KEYCAP_SEQUENCE.test(segment)) return 2
  if (REGIONAL_INDICATOR_PAIR.test(segment)) return 2
  if (segment.includes(VARIATION_SELECTOR_TEXT)) return 1
  if (segment.includes(VARIATION_SELECTOR_EMOJI) || segment.includes(ZERO_WIDTH_JOINER) || EMOJI_PRESENTATION.test(segment)) return 2
  return (isWideCodePoint(baseCode) ? 2 : 1) + trailingSpacingWidth(rest)
}

export function cellWidth(text: string): number {
  if (text.length === 0) return 0
  // Fast scan: while every UTF-16 unit is a verified single-cell glyph (printable ASCII and
  // the common UI markers, box drawing, block elements and braille) the width is exactly the
  // length — no regex, no segmenter, no glyph table. The first unit outside that safe set
  // (a combining mark, variation selector, ZWJ, surrogate, CJK/fullwidth form, control)
  // drops to the grapheme path, so parity with `string-width` is never traded for speed.
  let index = 0
  while (index < text.length && isSingleCellCodeUnit(text.charCodeAt(index))) index += 1
  if (index === text.length) return text.length
  let width = 0
  for (const { segment } of graphemeSegmenter.segment(text)) width += graphemeWidth(segment)
  return width
}

/**
 * The Unicode grapheme clusters of `text`, in order — the units {@link graphemeWidth} and
 * {@link cellWidth} measure, so anything that walks text by terminal cells (selection,
 * highlighting, copying) walks the same units the row was measured and wrapped in.
 *
 * A ZWJ sequence (`👩‍💻`), a flag, a keycap or a base with its combining mark (`e\u0301`) is
 * one cluster and is never split across a boundary. Printable ASCII is one cluster per
 * character, so that common case skips the segmenter.
 */
export function* graphemeSegments(text: string): Generator<string> {
  if (text.length === 0) return
  if (PRINTABLE_ASCII.test(text)) {
    for (let index = 0; index < text.length; index += 1) yield text[index] ?? ''
    return
  }
  for (const { segment } of graphemeSegmenter.segment(text)) yield segment
}

export function fitText(text: string, width: number): string {
  // Sanitize before measuring: a label that arrived with ANSI codes, tabs or a carriage
  // return has to be measured by what will actually be printed. A newline is a row break,
  // never part of a single-line fit, so it becomes a space here.
  const clean = sanitizeTerminalText(text).replace(/\n/g, ' ')
  if (cellWidth(clean) <= width) return clean
  if (PRINTABLE_ASCII.test(clean)) return `${clean.slice(0, Math.max(0, width - 1))}…`
  let out = ''
  let used = 0
  for (const { segment } of graphemeSegmenter.segment(clean)) {
    const w = graphemeWidth(segment)
    // Zero-width clusters ride along with their base glyph: a combining mark or a variation
    // selector must not be dropped because the base filled the last cell. A cluster is
    // never split, so a flag or an emoji is either kept whole or dropped whole.
    if (w > 0 && used + w > width - 1) break
    out += segment
    used += w
  }
  return out + '…'
}

export function padText(text: string, width: number): string {
  return text + ' '.repeat(Math.max(0, width - cellWidth(text)))
}

function sameStyle(a: Span, b: Span): boolean {
  return a.color === b.color && a.bg === b.bg && a.bold === b.bold && a.dim === b.dim && a.italic === b.italic
    && a.underline === b.underline && a.inverse === b.inverse && a.strikethrough === b.strikethrough
    // Two spans with different targets are not one link: merging them would silently
    // re-point the first span's text at the second's URL.
    && a.href === b.href
    // A warning mark is a producer's structural claim about the row, not styling: merging a
    // marked span into an unmarked one (or two different marks) would lose it.
    && a.warning === b.warning
}

export function mergeSpans(spans: Span[]): Span[] {
  const out: Span[] = []
  for (const span of spans) {
    if (span.text.length === 0) continue
    const last = out[out.length - 1]
    if (last !== undefined && sameStyle(last, span)) last.text += span.text
    else out.push({ ...span })
  }
  return out
}

/** Wrap styled spans to at most `width` cells, one grapheme cluster at a time. */
export function wrapSpans(spans: Span[], width: number): RenderedLine[] {
  const w = Math.max(4, width)
  const lines: Span[][] = [[]]
  let used = 0
  for (const span of spans) {
    // Sanitize (strip terminal codes, expand tabs to two cells, a lone `\r` → newline)
    // BEFORE measuring: a tab that measured 0 cells used to wrap as if it were not there,
    // and the gate then expanded it to two cells and truncated the tail of the row. A
    // newline that survived is a row break, and `wrapSpans` wraps one logical line, so it
    // becomes a space — `wrapParagraphs` is the one that splits lines.
    const text = sanitizeTerminalText(span.text).replace(/\n/g, ' ')
    if (text.length === 0) continue
    // Printable ASCII wraps one character per cell, with no segmentation.
    if (PRINTABLE_ASCII.test(text)) {
      // Fast path: the whole span fits on the current row, so no per-cell split is needed
      // (merging one-cell spans would put exactly this span back). A 5,000-row preview of
      // short ASCII lines therefore does not allocate a span object per character.
      if (used + text.length <= w) {
        lines[lines.length - 1]!.push({ ...span, text })
        used += text.length
        continue
      }
      // Overflow: fill each row with one sliced chunk of the room left instead of allocating
      // a span object per character. `mergeSpans` below folds adjacent same-style chunks back
      // into the very runs the per-character path produced, so the rows are identical.
      let pos = 0
      while (pos < text.length) {
        if (used >= w) { lines.push([]); used = 0 }
        const take = Math.min(w - used, text.length - pos)
        lines[lines.length - 1]!.push({ ...span, text: text.slice(pos, pos + take) })
        used += take
        pos += take
      }
      continue
    }
    for (const { segment } of graphemeSegmenter.segment(text)) {
      const cw = graphemeWidth(segment)
      // A zero-width cluster (a lone combining mark) belongs to the glyph before it:
      // wrapping there would put the accent on the next row by itself. A cluster is never
      // split, so a flag, keycap or ZWJ emoji is either kept whole or broken before it.
      if (cw > 0 && used + cw > w && used > 0) { lines.push([]); used = 0 }
      lines[lines.length - 1]!.push({ ...span, text: segment })
      used += cw
    }
  }
  // Every row after the first is a soft wrap of the same logical line: a copy that spans
  // the break must join it back rather than turn the width into a newline.
  return lines.map((line, index) => ({ spans: mergeSpans(line), ...(index > 0 ? { softWrap: true } : {}) }))
}

export function wrapParagraphs(spans: Span[], width: number): RenderedLine[] {
  const out: RenderedLine[] = []
  let current: Span[] = []
  const flush = (): void => { out.push(...wrapSpans(current, width)); current = [] }
  for (const span of spans) {
    // Sanitize BEFORE splitting on `\n`: a carriage return (`\r\n` or a lone `\r`) is a line
    // break, tabs expand to their two printed cells so they wrap like the text they render,
    // and terminal control sequences are gone before anything is measured.
    const parts = sanitizeTerminalText(span.text).split('\n')
    parts.forEach((part, index) => {
      if (index > 0) flush()
      if (part.length > 0) current.push({ ...span, text: part })
    })
  }
  flush()
  return out
}

export function plain(spans: Span[]): string {
  return spans.map(span => span.text).join('')
}

/** Cells of a decoration prefix (a gutter mark or prompt gutter), for `RenderedLine.decor`. */
export function decorOf(spans: readonly Span[]): number {
  return cellWidth(spans.map(span => span.text).join(''))
}

/**
 * Fit a rendered row to the terminal width, so it can never wrap into a second line.
 *
 * A row that has to give way is truncated in place, span by span, and the single `…` that
 * stands for the cut tail keeps the style of the span the cut landed in. Rebuilding the row
 * as one plain span dropped every `color`, `dim` and `italic`, so an over-wide row painted in
 * the terminal's default (white) style — a running worker's thinking row flipped between
 * purple label plus grey snippet and unstyled white as its newest thought line grew and
 * shrank. A row that already fits is returned untouched.
 */
export function clampRow(spans: Span[], width: number): Span[] {
  if (spans.length === 0) return spans
  const text = plain(spans)
  if (cellWidth(text) <= width) return spans
  // Four cells is the floor the row is clamped to: below it even the ellipsis would not fit.
  const limit = Math.max(4, width)
  const budget = limit - 1
  const kept: Span[] = []
  let used = 0
  let cutSpan: Span | undefined
  for (const span of spans) {
    const clean = sanitizeTerminalText(span.text).replace(/\n/g, ' ')
    if (clean.length === 0) continue
    let piece = ''
    let cut = false
    // Printable ASCII is one cell per character: sliced directly, as `fitText` does.
    if (PRINTABLE_ASCII.test(clean)) {
      const room = budget - used
      if (clean.length <= room) {
        piece = clean
        used += clean.length
      } else {
        piece = room > 0 ? clean.slice(0, room) : ''
        used = budget
        cut = true
      }
    } else {
      for (const { segment } of graphemeSegmenter.segment(clean)) {
        const w = graphemeWidth(segment)
        if (w > 0 && used + w > budget) { cut = true; break }
        piece += segment
        used += w
      }
    }
    if (piece.length > 0) kept.push({ ...span, text: piece })
    if (cut) { cutSpan = span; break }
  }
  const style = cutSpan ?? kept[kept.length - 1] ?? spans[spans.length - 1]
  const tail: Span = style === undefined ? { text: '…' } : { ...style, text: '…' }
  return mergeSpans([...kept, tail])
}

/**
 * The last gate before Ink: one row, terminal-safe, and never wider than the terminal.
 *
 * Fullscreen mode paints exactly `viewportHeight` rows, so a single row carrying a newline
 * (or a control sequence that moves the cursor) corrupts every row above it. This sanitizes
 * each span's text (`sanitizeTerminalText`, then any surviving `\r`/`\n` becomes a space) and
 * clamps the total cell width to `width`, keeping span styling intact and shrinking `decor`
 * to what actually survived.
 */
export function sanitizeRow(row: RenderedLine, width: number): RenderedLine {
  const limit = Math.max(1, Math.floor(width))
  // Fast path: a row of printable ASCII only, already inside the width, with nothing for
  // the gate to do — return it untouched instead of rebuilding its spans every frame.
  if (rowNeedsNoSanitizing(row, limit)) return row
  const spans: Span[] = []
  let used = 0
  let truncated = false
  for (const span of row.spans) {
    const text = sanitizeTerminalText(span.text).replace(/[\r\n]/g, ' ')
    if (text.length === 0) continue
    let kept = ''
    // Printable ASCII is one cell per character: no segmentation needed, and Ink measures it
    // the same way (`string-width` fast path).
    if (PRINTABLE_ASCII.test(text)) {
      const room = limit - used
      if (text.length <= room) {
        kept = text
        used += text.length
      } else {
        kept = room > 0 ? text.slice(0, room) : ''
        used = limit
        truncated = true
      }
    } else {
      // Truncate a cluster at a time: a row never splits a flag, keycap or ZWJ emoji in half
      // (Ink would then measure the halves as two wider glyphs and overflow the row).
      for (const { segment } of graphemeSegmenter.segment(text)) {
        const cw = graphemeWidth(segment)
        if (cw > 0 && used + cw > limit) { truncated = true; break }
        kept += segment
        used += cw
      }
    }
    if (kept.length > 0) {
      // The href is re-validated here, at the last gate before Ink: a span built in code
      // (a profile, a renderer, a future markdown feature) can never smuggle a target the
      // terminal would open blindly — an unsafe one is dropped and the text stays plain.
      if (span.href === undefined) {
        spans.push({ ...span, text: kept })
      } else {
        const href = safeHref(span.href)
        if (href === undefined) {
          const { href: _dropped, ...rest } = span
          spans.push({ ...rest, text: kept })
        } else {
          spans.push({ ...span, text: kept, href })
        }
      }
    }
    if (truncated) break
  }
  const merged = mergeSpans(spans)
  const decor = row.decor === undefined ? undefined : Math.min(row.decor, cellWidth(plain(merged)))
  return {
    ...row,
    spans: merged,
    ...(decor === undefined ? {} : { decor }),
  }
}

/**
 * Whether `sanitizeRow` has nothing to do to a row: every span is non-empty printable ASCII
 * (one cell per character, so no segmentation or control scrub is needed), the row fits in
 * `limit` cells, and its decoration does not exceed what survived.
 */
function rowNeedsNoSanitizing(row: RenderedLine, limit: number): boolean {
  let used = 0
  for (const span of row.spans) {
    if (span.text.length === 0 || !PRINTABLE_ASCII.test(span.text)) return false
    // A link target must be validated (or dropped) by the slow path: an unsafe href can
    // never take the fast path just because its text happens to be clean ASCII.
    if (span.href !== undefined && safeHref(span.href) !== span.href) return false
    used += span.text.length
    if (used > limit) return false
  }
  return row.decor === undefined || row.decor <= used
}

/**
 * Per-row memo for the paint gate. `LogRenderCache` hands the very same `RenderedLine`
 * objects back on every frame, so an unchanged row at an unchanged width is an identity hit
 * (one `WeakMap` lookup) instead of a re-sanitize — a 17k-row transcript then costs nothing
 * per 50 ms tick while nothing changed. The row object is the key, so it is collected with
 * the render that produced it.
 */
const sanitizedRowCache = new WeakMap<RenderedLine, { width: number; row: RenderedLine }>()

/** `sanitizeRow` memoised per row object and width (see {@link sanitizedRowCache}). */
export function sanitizeRowCached(row: RenderedLine, width: number): RenderedLine {
  const limit = Math.max(1, Math.floor(width))
  const hit = sanitizedRowCache.get(row)
  if (hit !== undefined && hit.width === limit) return hit.row
  const result = sanitizeRow(row, limit)
  sanitizedRowCache.set(row, { width: limit, row: result })
  return result
}

/** Body beside *mark* on its first line and *rest* on the others (FreeHand's gutter); body wraps inside. */
export function gutter(mark: Span[], body: Span[], width: number, rest?: Span[]): RenderedLine[] {
  const markText = plain(mark)
  const restSpans = rest ?? [{ text: ' '.repeat(cellWidth(markText)) }]
  const bodyWidth = Math.max(10, width - cellWidth(markText))
  const wrapped = wrapParagraphs(body, bodyWidth)
  const markWidth = cellWidth(markText)
  const restWidth = cellWidth(plain(restSpans))
  return wrapped.map((line, index) => ({
    spans: mergeSpans([...(index === 0 ? mark : restSpans).map(s => ({ ...s })), ...line.spans]),
    decor: index === 0 ? markWidth : restWidth,
    // The gutter only changes the mark; a wrapped row is still the same logical line.
    ...(line.softWrap === true ? { softWrap: true } : {}),
  }))
}

// ---- text helpers after Microsoft FreeHand (MIT) ----------------------------------------------------------------- //
const IRREGULAR: Record<string, string> = {
  being: 'was', beginning: 'began', breaking: 'broke', bringing: 'brought', building: 'built',
  buying: 'bought', catching: 'caught', choosing: 'chose', coming: 'came', cutting: 'cut',
  dealing: 'dealt', digging: 'dug', doing: 'did', drawing: 'drew', feeling: 'felt', finding: 'found',
  getting: 'got', giving: 'gave', going: 'went', having: 'had', hitting: 'hit', holding: 'held',
  keeping: 'kept', knowing: 'knew', laying: 'laid', leading: 'led', leaving: 'left', letting: 'let',
  losing: 'lost', making: 'made', meaning: 'meant', meeting: 'met', paying: 'paid', putting: 'put',
  reading: 'read', running: 'ran', saying: 'said', seeing: 'saw', seeking: 'sought', selling: 'sold',
  sending: 'sent', setting: 'set', shooting: 'shot', showing: 'showed', sitting: 'sat',
  speaking: 'spoke', spending: 'spent', splitting: 'split', standing: 'stood', sticking: 'stuck',
  taking: 'took', teaching: 'taught', telling: 'told', thinking: 'thought', understanding: 'understood',
  winning: 'won', writing: 'wrote',
}
const NOT_VERBS = new Set(['anything', 'billing', 'ceiling', 'evening', 'everything', 'morning', 'nothing', 'pricing', 'something', 'spring', 'string', 'thing', 'things'])

/** "Clarifying the task" -> "Clarified the task" (FreeHand's past_tense). */
export function pastTense(title: string): string {
  const words = title.split(' ')
  const past = (word: string): string | undefined => {
    const low = word.toLowerCase()
    if (!low.endsWith('ing') || low.length < 5 || !/^[a-z]+$/.test(low) || NOT_VERBS.has(low)) return undefined
    let done: string | undefined
    for (const prefix of ['', 're', 'un', 'over', 'out', 'mis', 'under']) {
      if (low.startsWith(prefix)) {
        const stem = low.slice(prefix.length)
        if (IRREGULAR[stem] !== undefined) { done = prefix + IRREGULAR[stem]; break }
      }
    }
    if (done === undefined) {
      const stem = low.slice(0, -3)
      done = stem.endsWith('y') && !'aeiou'.includes(stem.at(-2) ?? '') ? `${stem.slice(0, -1)}ied` : stem.endsWith('e') ? `${stem}d` : `${stem}ed`
    }
    return word[0] === word[0]?.toUpperCase() ? done.charAt(0).toUpperCase() + done.slice(1) : done
  }
  const first = words.length > 0 ? past(words[0] ?? '') : undefined
  if (first === undefined) return title
  words[0] = first
  for (let i = 1; i < words.length - 1; i++) {
    if ((words[i] === 'and' || words[i] === 'or') && past(words[i + 1] ?? '') !== undefined) words[i + 1] = past(words[i + 1] ?? '') ?? words[i + 1] ?? ''
  }
  return words.join(' ')
}

export function kfmt(n: number): string {
  return n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${(n / 1e3).toFixed(1)}K` : String(Math.trunc(n))
}

export function duration(seconds: number): string {
  const s = Math.trunc(seconds)
  return s < 60 ? `${s}s` : s < 3600 ? `${Math.trunc(s / 60)}m ${String(s % 60).padStart(2, '0')}s` : `${Math.trunc(s / 3600)}h ${String(Math.trunc(s % 3600 / 60)).padStart(2, '0')}m`
}

export function shortPath(path: string, home: string = process.env.HOME ?? ''): string {
  if (home.length > 0 && (path === home || path.startsWith(`${home}/`))) return `~${path.slice(home.length)}`
  return path
}

/** Extract the reasoning step's title the way FreeHand does: "**Title**" or the first line. */
export function reasoningTitle(text: string): { title: string; body: string } {
  const match = /^\s*\*\*(.+?)\*\*\s*/s.exec(text)
  // The label lands on the one-line activity row, so every whitespace run (a multi-line
  // `**…\n…**` heading included) collapses to a single space.
  if (match !== null) return { title: (match[1] ?? '').replace(/\s+/g, ' ').trim(), body: text.slice(match[0].length).trim() }
  const trimmed = text.trim()
  if (trimmed.length === 0) return { title: '', body: '' }
  const first = trimmed.split('\n')[0] ?? ''
  const rest = trimmed.slice(first.length).trim()
  // dsh reasoning has no bold title: the first line is the label, the whole text is what expands under it.
  return { title: first.slice(0, 100).replace(/\s+/g, ' ').trim(), body: rest.length > 0 ? rest : trimmed }
}
