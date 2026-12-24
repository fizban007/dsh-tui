/**
 * Lightweight, zero-dependency syntax highlighting for fenced code blocks.
 *
 * The highlighter is pure and profile-agnostic: it turns a fence's body and language tag
 * into one `Span[]` per source line, styling only through the palette's own role names so
 * both themes read correctly:
 *
 * - keywords, JSON/YAML/TOML keys and TOML `[section]` headers -> `accent`
 * - strings (with backslash escapes and multi-line forms) -> `str`
 * - numbers and literal values (`true`, `null`, `None`, `nil`, ...) -> `num`
 * - comments (`//`, `/* *\/`, `#`, `--`) -> dim
 * - diff/patch lines -> `add` / `del` / `accent` (hunks) / dim (file headers)
 *
 * Everything else — identifiers, operators, punctuation — keeps the terminal's default
 * colour: a chat transcript wants crisp code, not confetti.
 *
 * Two guarantees: the function never throws, and no span it returns ever contains a `\n`
 * (each returned entry is one source line). Oversized input (a pasted log) skips scanning
 * and falls back to unhighlighted rows instead of spending the frame in a regex loop.
 */
import { mergeSpans, type Span } from './lines.js'

// ---- language configuration ------------------------------------------------------------------ //

/** A quote delimiter: `multiline` ones carry their state into the next line. */
interface QuoteSpec {
  delim: string
  multiline: boolean
}

interface LangConfig {
  keywords: ReadonlySet<string>
  literals: ReadonlySet<string>
  lineComments: readonly string[]
  blockComment?: readonly [string, string]
  /** Longest first, so `"""` is tried before `"`. */
  quotes: readonly QuoteSpec[]
  /** `'a'` / `'\n'` char literals, recognised only when they really are one char (Rust lifetimes). */
  charLiteral?: boolean
  /** SQL: identifiers are matched against the keyword sets case-insensitively. */
  caseInsensitive?: boolean
  /** Delimiters that turn the token before them into a key (JSON `:`, YAML `:`, TOML `=`). */
  keys?: readonly string[]
  /** TOML `[section]` headers. */
  section?: boolean
}

const words = (list: string): ReadonlySet<string> => new Set(list.trim().split(/\s+/).filter(word => word.length > 0))

const quotes = (...specs: readonly (readonly [string, boolean])[]): readonly QuoteSpec[] =>
  specs
    .map(([delim, multiline]) => ({ delim, multiline }))
    .sort((a, b) => b.delim.length - a.delim.length)

const PLAIN_QUOTES = quotes(['"', false], ["'", false])
const TEMPLATE_QUOTES = quotes(['"', false], ["'", false], ['`', true])
const TRIPLE_QUOTES = quotes(['"', false], ["'", false], ['"""', true], ["'''", true])

const JS_KEYWORDS = words(`
  async await break case catch class const continue debugger default delete do else enum export extends
  finally for from function get if implements import in instanceof interface is keyof let namespace new of
  private protected public readonly return satisfies set static super switch this throw try type typeof var
  void while with yield abstract declare infer module require override accessor
`)
const JS_LITERALS = words('true false null undefined NaN Infinity')

const PYTHON_KEYWORDS = words(`
  and as assert async await break class continue def del elif else except finally for from global if import in
  is lambda nonlocal not or pass raise return try while with yield match case
`)
const PYTHON_LITERALS = words('True False None')

const RUST_KEYWORDS = words(`
  as async await break const continue crate dyn else enum extern fn for if impl in let loop match mod move mut
  pub ref return self Self static struct super trait type unsafe use where while
`)
const RUST_LITERALS = words('true false')

const GO_KEYWORDS = words(`
  break case chan const continue default defer else fallthrough for func go goto if import interface map package
  range return select struct switch type var
`)
const GO_LITERALS = words('true false nil iota')

const C_KEYWORDS = words(`
  auto bool break case catch char class const constexpr continue default delete do double else enum explicit
  extern float for friend goto if inline int long mutable namespace new noexcept operator private protected
  public register return short signed sizeof static struct switch template this throw try typedef typename
  union unsigned using virtual void volatile while include define ifdef ifndef endif pragma undef elif error
  defined
`)
const C_LITERALS = words('true false nullptr NULL')

const SHELL_KEYWORDS = words(`
  if then else elif fi for do done while until case esac in function export local readonly return declare unset
  set shift trap break continue exit source alias
`)
const SHELL_LITERALS = words('true false')

const SQL_KEYWORDS = words(`
  select from where insert into values update set delete create table drop alter add index view join left right
  inner outer full cross on group by order having limit offset as and or not is in like ilike between distinct
  union all exists case when then else end primary key foreign references constraint default unique desc asc
  count sum avg min max coalesce cast nulls first last over partition begin commit rollback transaction with
  recursive returning
`)
const SQL_LITERALS = words('null true false')

const JSON_LITERALS = words('true false null')
const YAML_LITERALS = words('true false null yes no on off')
const TOML_LITERALS = words('true false')

const CONFIGS: Record<string, LangConfig> = {
  js: { keywords: JS_KEYWORDS, literals: JS_LITERALS, lineComments: ['//'], blockComment: ['/*', '*/'], quotes: TEMPLATE_QUOTES },
  python: { keywords: PYTHON_KEYWORDS, literals: PYTHON_LITERALS, lineComments: ['#'], quotes: TRIPLE_QUOTES },
  rust: {
    keywords: RUST_KEYWORDS, literals: RUST_LITERALS, lineComments: ['//'], blockComment: ['/*', '*/'],
    quotes: quotes(['"', false]), charLiteral: true,
  },
  go: {
    keywords: GO_KEYWORDS, literals: GO_LITERALS, lineComments: ['//'], blockComment: ['/*', '*/'],
    quotes: quotes(['"', false], ['`', true]), charLiteral: true,
  },
  c: {
    keywords: C_KEYWORDS, literals: C_LITERALS, lineComments: ['//'], blockComment: ['/*', '*/'],
    quotes: quotes(['"', false]), charLiteral: true,
  },
  shell: { keywords: SHELL_KEYWORDS, literals: SHELL_LITERALS, lineComments: ['#'], quotes: PLAIN_QUOTES },
  json: { keywords: new Set(), literals: JSON_LITERALS, lineComments: [], quotes: quotes(['"', false]), keys: [':'] },
  jsonc: {
    keywords: new Set(), literals: JSON_LITERALS, lineComments: ['//'], blockComment: ['/*', '*/'],
    quotes: quotes(['"', false]), keys: [':'],
  },
  yaml: { keywords: new Set(), literals: YAML_LITERALS, lineComments: ['#'], quotes: PLAIN_QUOTES, keys: [':'] },
  toml: {
    keywords: new Set(), literals: TOML_LITERALS, lineComments: ['#'], quotes: TRIPLE_QUOTES,
    keys: [':', '='], section: true,
  },
  sql: {
    keywords: SQL_KEYWORDS, literals: SQL_LITERALS, lineComments: ['--'], blockComment: ['/*', '*/'],
    quotes: quotes(["'", false]), caseInsensitive: true,
  },
}

/** Language tags (lowercased) to the config that colours them. */
const ALIASES: Record<string, string> = {
  js: 'js', jsx: 'js', mjs: 'js', cjs: 'js', javascript: 'js',
  ts: 'js', tsx: 'js', typescript: 'js',
  py: 'python', python: 'python',
  rs: 'rust', rust: 'rust',
  go: 'go', golang: 'go',
  c: 'c', h: 'c', cpp: 'c', cc: 'c', cxx: 'c', hpp: 'c', hh: 'c', java: 'c', cs: 'c', csharp: 'c',
  sh: 'shell', bash: 'shell', zsh: 'shell', fish: 'shell', shell: 'shell', console: 'shell',
  json: 'json', jsonc: 'jsonc',
  yml: 'yaml', yaml: 'yaml',
  toml: 'toml',
  sql: 'sql',
}

/** Fence languages whose body is plain text, painted in the `code` colour. */
const PLAIN_LANGS = new Set(['', 'text', 'default', 'plaintext'])

/** Diff-ish fence tags: line-prefix colouring instead of token scanning. */
const DIFF_LANGS = new Set(['diff', 'patch'])

/** A pasted log should not be scanned: past these sizes the block stays uncoloured. */
const MAX_LINES = 2000
const MAX_LINE_CHARS = 4000

// ---- styles ---------------------------------------------------------------------------------- //

type Role = 'kw' | 'str' | 'num' | 'comment' | 'key'

const STYLES: Record<Role, Omit<Span, 'text'>> = {
  kw: { color: 'accent' },
  str: { color: 'str' },
  num: { color: 'num' },
  comment: { dim: true },
  key: { color: 'accent' },
}

// ---- scanning -------------------------------------------------------------------------------- //

/** Cross-line state: an open block comment, or an open multi-line string delimiter. */
interface ScanState {
  block: boolean
  quote: string | undefined
}

const NUMBER = /^(?:0[xX][0-9a-fA-F_]+|0[bB][01_]+|0[oO][0-7_]+|(?:\d[\d_]*(?:\.[\d_]+)?|\.\d[\d_]*)(?:[eE][+-]?[\d_]+)?)(?:[a-zA-Z_][a-zA-Z0-9_]*)?/
const IDENTIFIER = /^[A-Za-z_$][A-Za-z0-9_$]*/
const CHAR_LITERAL = /^'(?:\\.|[^'\\])'/

/** Index just past the closing `delim`, honouring backslash escapes; `-1` when unclosed. */
function findQuoteEnd(line: string, from: number, delim: string): number {
  let index = from
  while (index < line.length) {
    if (line.charAt(index) === '\\') {
      index += 2
      continue
    }
    if (line.startsWith(delim, index)) return index + delim.length
    index += 1
  }
  return -1
}

/** Whether only indentation (or a YAML `- ` bullet) precedes `index` on this line. */
function startsLine(line: string, index: number): boolean {
  return /^[\s-]*$/.test(line.slice(0, index))
}

/** Whether the next non-space text after `index` is one of `delims` (so the token is a key). */
function keyFollows(line: string, index: number, delims: readonly string[]): boolean {
  let cursor = index
  while (cursor < line.length && (line.charAt(cursor) === ' ' || line.charAt(cursor) === '\t')) cursor += 1
  return delims.some(delim => line.startsWith(delim, cursor))
}

/** Colour one line, carrying block-comment / multi-line-string state across calls. */
function tokenizeLine(line: string, cfg: LangConfig, state: ScanState): Span[] {
  const spans: Span[] = []
  let plainText = ''
  const flush = (): void => {
    if (plainText.length > 0) {
      spans.push({ text: plainText })
      plainText = ''
    }
  }
  const emit = (text: string, role: Role): void => {
    if (text.length === 0) return
    flush()
    spans.push({ text, ...STYLES[role] })
  }

  let index = 0
  while (index < line.length) {
    const char = line.charAt(index)

    // Continuing a block comment opened on an earlier line.
    if (state.block && cfg.blockComment !== undefined) {
      const close = cfg.blockComment[1]
      const end = line.indexOf(close, index)
      if (end < 0) {
        emit(line.slice(index), 'comment')
        index = line.length
        break
      }
      emit(line.slice(index, end + close.length), 'comment')
      index = end + close.length
      state.block = false
      continue
    }

    // Continuing a multi-line string opened on an earlier line.
    if (state.quote !== undefined) {
      const end = findQuoteEnd(line, index, state.quote)
      if (end < 0) {
        emit(line.slice(index), 'str')
        index = line.length
        break
      }
      emit(line.slice(index, end), 'str')
      index = end
      state.quote = undefined
      continue
    }

    // An opening block comment: one line, or carried into the next.
    if (cfg.blockComment !== undefined && line.startsWith(cfg.blockComment[0], index)) {
      const open = cfg.blockComment[0]
      const close = cfg.blockComment[1]
      const end = line.indexOf(close, index + open.length)
      if (end < 0) {
        state.block = true
        emit(line.slice(index), 'comment')
        index = line.length
        break
      }
      emit(line.slice(index, end + close.length), 'comment')
      index = end + close.length
      continue
    }

    // A line comment swallows the rest of the line.
    const marker = cfg.lineComments.find(candidate => line.startsWith(candidate, index))
    if (marker !== undefined) {
      emit(line.slice(index), 'comment')
      index = line.length
      break
    }

    // TOML `[section]` header.
    if (cfg.section === true && char === '[' && startsLine(line, index)) {
      const end = line.indexOf(']', index + 1)
      if (end > index) {
        emit(line.slice(index, end + 1), 'key')
        index = end + 1
        continue
      }
    }

    // A char literal (`'\n'`, `'a'`): only when it really is one character, so Rust
    // lifetimes (`&'a str`) stay plain text.
    if (cfg.charLiteral === true && char === "'") {
      const match = CHAR_LITERAL.exec(line.slice(index))
      if (match !== null) {
        emit(match[0], 'str')
        index += match[0].length
        continue
      }
    }

    // Strings, single- and multi-line.
    const quote = cfg.quotes.find(spec => line.startsWith(spec.delim, index))
    if (quote !== undefined) {
      const end = findQuoteEnd(line, index + quote.delim.length, quote.delim)
      const role: Role = cfg.keys !== undefined && keyFollows(line, end < 0 ? line.length : end, cfg.keys) ? 'key' : 'str'
      if (end < 0) {
        // Unclosed: a multi-line delimiter carries on, a single-line one is malformed source
        // and simply colours to the end of its line.
        if (quote.multiline) state.quote = quote.delim
        emit(line.slice(index), role)
        index = line.length
        break
      }
      emit(line.slice(index, end), role)
      index = end
      continue
    }

    // Numbers, including hex/binary/octal, underscores, exponents and type suffixes.
    if ((char >= '0' && char <= '9') || (char === '.' && (line.charAt(index + 1) >= '0' && line.charAt(index + 1) <= '9'))) {
      const match = NUMBER.exec(line.slice(index))
      if (match !== null) {
        emit(match[0], 'num')
        index += match[0].length
        continue
      }
    }

    // Identifiers: keywords, literal values, or a bare key before `:`/`=`.
    const word = IDENTIFIER.exec(line.slice(index))
    if (word !== null) {
      const text = word[0]
      const lookup = cfg.caseInsensitive === true ? text.toLowerCase() : text
      if (cfg.keywords.has(lookup)) {
        emit(text, 'kw')
        index += text.length
        continue
      }
      if (cfg.literals.has(lookup)) {
        emit(text, 'num')
        index += text.length
        continue
      }
      if (cfg.keys !== undefined && startsLine(line, index) && keyFollows(line, index + text.length, cfg.keys)) {
        emit(text, 'key')
        index += text.length
        continue
      }
      plainText += text
      index += text.length
      continue
    }

    plainText += char
    index += 1
  }
  flush()
  return mergeSpans(spans)
}

/** One diff/patch line: file headers dim, hunk headers accent, `+` added, `-` removed. */
function diffLineSpans(line: string): Span[] {
  if (line.length === 0) return []
  if (line.startsWith('+++') || line.startsWith('---')) return [{ text: line, dim: true }]
  if (line.startsWith('@@')) return [{ text: line, color: 'accent' }]
  if (line.startsWith('+')) return [{ text: line, color: 'add' }]
  if (line.startsWith('-')) return [{ text: line, color: 'del' }]
  return [{ text: line }]
}

const UNCOLOURED = (lines: readonly string[]): Span[][] =>
  lines.map(line => (line.length === 0 ? [] : [{ text: line }]))

// ---- public API ------------------------------------------------------------------------------ //

/**
 * Highlight `code` as language `lang`: one `Span[]` per source line (an empty line yields an
 * empty array, so a code frame still draws its rail). Unknown languages and plaintext fences
 * degrade gracefully, and nothing here can throw.
 */
export function highlightCodeBlock(code: string, lang: string): Span[][] {
  const lines = code.split('\n')
  const tag = (lang.trim().split(/\s+/)[0] ?? '').toLowerCase()
  if (PLAIN_LANGS.has(tag)) {
    return lines.map(line => (line.length === 0 ? [] : [{ text: line, color: 'code' as const }]))
  }
  if (DIFF_LANGS.has(tag)) return lines.map(diffLineSpans)
  const canonical = ALIASES[tag]
  const cfg = canonical === undefined ? undefined : CONFIGS[canonical]
  if (cfg === undefined) return UNCOLOURED(lines)
  if (lines.length > MAX_LINES) return UNCOLOURED(lines)
  const state: ScanState = { block: false, quote: undefined }
  return lines.map(line => {
    if (line.length === 0) return []
    // A pathological line (a minified bundle, a pasted log) is not worth scanning: it keeps
    // the terminal's default colour and leaves the state machine where it was.
    if (line.length > MAX_LINE_CHARS) return [{ text: line }]
    return tokenizeLine(line, cfg, state)
  })
}
