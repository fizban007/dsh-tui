/** Palette, colour math and sizes after Microsoft FreeHand (MIT), with a dsh wordmark in place of its braille f. */

import { cellWidth, type RenderedLine, type Span } from './text.js'

export type ThemeName = 'dark' | 'light'

export interface Palette {
  accent: string; text: string; dim: string; rule: string; ok: string; err: string; warn: string
  code: string; shell: string; str: string; num: string
  add_bg: string; del_bg: string; add_word_bg: string; del_word_bg: string; add: string; del: string; band: string
  s1: string; s2: string; s3: string; s4: string; s5: string; s6: string; s7: string; s8: string
}

function spectrumPalette(roles: Record<string, string>, stops: string): Palette {
  const palette: Record<string, string> = { ...roles }
  stops.split(' ').forEach((color, index) => { palette[`s${index + 1}`] = color ?? '#000000' })
  return palette as unknown as Palette
}

export const PALETTES: Record<ThemeName, Palette> = {
  dark: spectrumPalette({
    accent: '#A48BFF', text: '#F5F5F2', dim: '#9C9CA1', rule: '#55555C', ok: '#5CC98B',
    err: '#FF6B6B', warn: '#F2B84B', code: '#8FB6FF', shell: '#FF4D8D', str: '#9AD9AE', num: '#EDC27A',
    add_bg: '#14361F', del_bg: '#451A20', add_word_bg: '#235C36', del_word_bg: '#732A35',
    add: '#7EE2A8', del: '#FFA8B4', band: '#26262B',
  }, '#FFC42E #FF8A2A #FF4A4A #FF4D8D #D43DD0 #7A4DFF #3A78FF #22C3F3'),
  light: spectrumPalette({
    accent: '#6B3FF2', text: '#0B0B0C', dim: '#66666B', rule: '#B4B4AE', ok: '#1A7F37',
    err: '#CF222E', warn: '#8F5F00', code: '#2A5FD1', shell: '#D92A5E', str: '#22723F', num: '#8A5300',
    add_bg: '#DCF3E0', del_bg: '#FBE2E0', add_word_bg: '#AEE5BA', del_word_bg: '#F4B8B4',
    add: '#1A7F37', del: '#CF222E', band: '#E9E9E4',
  }, '#D49400 #E86A0C #EC3B3B #EC3A7C #C232BE #6B3FF2 #2F6BF0 #0FA3D6'),
}

export const WHITE = '#ffffff'
export const BREATH = 2.6
export const SWEEP = 3.0
export const DOT = '●'
export const PIPE = ' │'
export const BRANCH = ' ├─ '
export const CLOSE = ' ╰─ '
export const INDENT = ' │    '

// ---- turn rail ---------------------------------------------------------------------------------- //

/**
 * Style overrides a rail span builder accepts.
 */
export interface RailSpanOptions {
  /** Background palette color (hex) for a banded row, e.g. the user prompt bar. */
  bg?: string
  /** Dim the span (the settled Thought header's muted gutter). */
  dim?: boolean
}

/**
 * The geometry one turn rail is built from: every slot's raw text plus the palette color key
 * its non-empty spine strings are painted with.
 *
 * A theme selects a rail alongside its palette: `FREEHAND_RAIL` draws the vertical `│` turn
 * spine, `SPINELESS_RAIL` the same grammar drawn with spaces alone, so a renderer never
 * hardcodes a spine string of its own.
 */
export interface TurnRailSpec {
  readonly id: string
  readonly hasSpine: boolean
  /** Palette color key applied to non-empty spine strings (typically `'rule'`; omit for spineless). */
  readonly color?: string
  /** Turn branch arm (` ├─ ` FreeHand, `'  '` spineless); its width equals the bar's. */
  readonly branch: string
  /** Continuation / card margin (` │  ` FreeHand). */
  readonly bar: string
  /** Subrow gutter beneath a branch (` │    ` FreeHand). */
  readonly subrow: string
  /** Deeper subrow gutter (an expanded thinking tail beneath a subrow). */
  readonly deepSubrow: string
  /** Plain spaces indenting expanded thought body rows (no `│`, like the branch plus its marker). */
  readonly bodyIndent: string
  /** Margin for a row printed outside an open turn. */
  readonly idleLead: string
  /** The inter-block separator (` │` FreeHand, `''` spineless). */
  readonly spacer: string
  /** Turn-end footer arm (` ╰─ ` FreeHand). */
  readonly footer: string
}

/**
 * The resolved turn rail renderers and composers draw their spine through.
 *
 * Every slot exposes its raw text, its precomputed display width (the exact `decor` a row
 * built from it carries) and a span builder. A builder for an empty slot returns `[]`, so a
 * spineless rail never emits zero-width spans.
 */
export interface TurnRail {
  readonly id: string
  readonly hasSpine: boolean
  /** Raw text values (for `renderUnifiedDiff`/`todoListLines`/btw lead and exact cell math). */
  readonly branchText: string
  readonly barText: string
  readonly subrowText: string
  readonly deepSubrowText: string
  readonly bodyIndentText: string
  readonly idleLeadText: string
  readonly spacerText: string
  readonly footerText: string
  /** Precomputed display widths (exact `RenderedLine.decor` values). */
  readonly branchWidth: number
  readonly barWidth: number
  readonly subrowWidth: number
  readonly deepSubrowWidth: number
  readonly bodyIndentWidth: number
  readonly idleLeadWidth: number
  readonly spacerWidth: number
  readonly footerWidth: number
  /** Span builders: return `[]` when the slot text is empty so no zero-width spans are emitted. */
  branch(opts?: RailSpanOptions): Span[]
  bar(opts?: RailSpanOptions): Span[]
  subrow(opts?: RailSpanOptions): Span[]
  deepSubrow(opts?: RailSpanOptions): Span[]
  bodyIndent(opts?: RailSpanOptions): Span[]
  /** Outside-turn vs inside-turn margin for `notice`, `info` and `shell` cards. */
  lead(inTurn: boolean, opts?: RailSpanOptions): Span[]
  /** Outer margin for `/btw` cards: `barText` in-turn, spaces of `barWidth` when idle. */
  cardLead(inTurn: boolean): string
  footer(opts?: RailSpanOptions): Span[]
  /** Spaces matching `footerWidth`, for wrapped continuation lines of a turn-end receipt. */
  footerRest(): Span[]
  /** Centralized inter-block separator row (`inTurn ? rail spacer : blank row`). */
  spacer(inTurn?: boolean): RenderedLine
}

/** Build one turn rail from its spec. Pure: no palette lookup, every color is a palette key. */
export function createTurnRail(spec: TurnRailSpec): TurnRail {
  const styled = (text: string, useColor: boolean, opts?: RailSpanOptions): Span[] => {
    if (text.length === 0) return []
    const span: Span = { text }
    if (useColor && spec.color !== undefined) span.color = spec.color
    if (opts?.bg !== undefined && opts.bg.length > 0) span.bg = opts.bg
    if (opts?.dim === true) span.dim = true
    return [span]
  }
  const branchText = spec.branch
  const barText = spec.bar
  const subrowText = spec.subrow
  const deepSubrowText = spec.deepSubrow
  const bodyIndentText = spec.bodyIndent
  const idleLeadText = spec.idleLead
  const spacerText = spec.spacer
  const footerText = spec.footer
  const branchWidth = cellWidth(branchText)
  const barWidth = cellWidth(barText)
  const subrowWidth = cellWidth(subrowText)
  const deepSubrowWidth = cellWidth(deepSubrowText)
  const bodyIndentWidth = cellWidth(bodyIndentText)
  const idleLeadWidth = cellWidth(idleLeadText)
  const spacerWidth = cellWidth(spacerText)
  const footerWidth = cellWidth(footerText)
  return {
    id: spec.id,
    hasSpine: spec.hasSpine,
    branchText,
    barText,
    subrowText,
    deepSubrowText,
    bodyIndentText,
    idleLeadText,
    spacerText,
    footerText,
    branchWidth,
    barWidth,
    subrowWidth,
    deepSubrowWidth,
    bodyIndentWidth,
    idleLeadWidth,
    spacerWidth,
    footerWidth,
    branch: opts => styled(branchText, true, opts),
    bar: opts => styled(barText, true, opts),
    subrow: opts => styled(subrowText, true, opts),
    deepSubrow: opts => styled(deepSubrowText, true, opts),
    // Plain spaces need no colour: only a background band or dim flag is carried.
    bodyIndent: opts => styled(bodyIndentText, false, opts),
    lead: (inTurn, opts) => (inTurn ? styled(barText, true, opts) : styled(idleLeadText, false, opts)),
    cardLead: inTurn => (inTurn ? barText : ' '.repeat(barWidth)),
    footer: opts => styled(footerText, true, opts),
    footerRest: () => (footerWidth === 0 ? [] : [{ text: ' '.repeat(footerWidth) }]),
    spacer: (inTurn = true) => (inTurn && spacerWidth > 0
      ? { spans: styled(spacerText, true), decor: spacerWidth }
      : { spans: [] }),
  }
}

/** The FreeHand turn rail: the vertical `│` spine every FreeHand row hangs off (the default). */
export const FREEHAND_RAIL: TurnRail = createTurnRail({
  id: 'freehand',
  hasSpine: true,
  color: 'rule',
  branch: BRANCH,
  bar: ' │  ',
  subrow: INDENT,
  deepSubrow: ' │      ',
  bodyIndent: '      ',
  idleLead: '  ',
  spacer: PIPE,
  footer: CLOSE,
})

/**
 * The spineless rail: the same grammar drawn with spaces alone, for a future theme that
 * drops the vertical spine (no `│`, `├─` or `╰─` glyph anywhere in a turn).
 */
export const SPINELESS_RAIL: TurnRail = createTurnRail({
  id: 'spineless',
  hasSpine: false,
  branch: '  ',
  bar: '  ',
  subrow: '    ',
  deepSubrow: '      ',
  bodyIndent: '    ',
  idleLead: '  ',
  spacer: '',
  footer: '  ',
})

/** The rail a render source names, or the FreeHand default when it names none. */
export function railOf(source?: { rail?: TurnRail }): TurnRail {
  return source?.rail ?? FREEHAND_RAIL
}

/** Dark unless the terminal's background (COLORFGBG) says light — FreeHand's fallback without an OSC 11 reply. */
export function detectTheme(env: NodeJS.ProcessEnv = process.env): ThemeName {
  const fgbg = env.COLORFGBG ?? ''
  const background = Number.parseInt(fgbg.split(';').at(-1) ?? '', 10)
  if (Number.isNaN(background)) return 'dark'
  return background === 7 || background === 15 ? 'light' : 'dark'
}

/** A user's theme choice: an explicit palette, or `auto` to follow the terminal background. */
export type ThemePreference = 'auto' | ThemeName

/** Every valid theme preference, in `/theme` and `/config` cycling order. */
export const THEME_PREFERENCES = ['auto', 'dark', 'light'] as const

/** RGB triples a terminal reports, each channel 0–255. */
export interface RgbColor { r: number; g: number; b: number }

/** OSC 11 query: "what is your background colour?". */
const OSC11_QUERY = '\x1b]11;?\x07'
/**
 * DA1 ("what are you?") sentinel sent right after the OSC 11 query. A terminal that
 * ignores OSC 11 still answers DA1 (`\x1b[?...c`), so the probe can stop the moment that
 * reply shows up instead of waiting out the whole timeout. A terminal that answers both
 * sends this reply a few milliseconds after the OSC 11 one, so the probe keeps owning the
 * terminal until it lands too (otherwise the tty echoes `\x1b[?1;2;4c` onto the screen).
 */
const DA1_QUERY = '\x1b[c'
/**
 * A complete OSC 11 colour reply (BEL- or ST-terminated): `rgb:` with three channels, or
 * the urxvt `rgba:` form with a fourth alpha channel (ignored for luminance).
 */
const OSC11_REPLY_SOURCE =
  '\\x1b\\]11;rgba?:[0-9a-fA-F]{1,4}/[0-9a-fA-F]{1,4}/[0-9a-fA-F]{1,4}(?:/[0-9a-fA-F]{1,4})?(?:\\x07|\\x1b\\\\)'
/** A complete DA1 reply (`\x1b[?...c`). */
const DA1_REPLY_SOURCE = '\\x1b\\[\\?[0-9;]*c'
const DA1_REPLY = new RegExp(DA1_REPLY_SOURCE)
/** Either reply, for stripping the terminal's own bytes out of the probe's buffer. */
const TERMINAL_REPLY = new RegExp(`${OSC11_REPLY_SOURCE}|${DA1_REPLY_SOURCE}`, 'g')
/**
 * A trailing, still-incomplete reply: never unshift half an escape sequence back into
 * stdin. Covers the exact-timeout tails too — a split ST terminator (`\x1b]11;rgb:…\x1b`),
 * a truncated OSC 11 introducer (`\x1b]11`, `\x1b]1`, `\x1b]`) and a partial DA1 reply
 * (`\x1b[?1;2`) — so none of those bytes leak into the composer. A lone ESC is left alone:
 * it may be a real Esc keystroke.
 */
const PARTIAL_REPLY_TAIL = /\x1b(?:\](?:1(?:1(?:;[^\x07\x1b]*\x1b?)?)?)?|\[[?0-9;]*)$/

/** Signals that can land while the probe owns the terminal in raw mode. */
const PROBE_SIGNALS: readonly NodeJS.Signals[] = ['SIGINT', 'SIGTERM', 'SIGHUP']

/** Where the probe listens for and re-raises fatal signals (injectable for tests). */
export interface ProbeSignalTarget {
  on(signal: NodeJS.Signals, listener: () => void): void
  off(signal: NodeJS.Signals, listener: () => void): void
  /** After restoring the terminal: re-raise the signal so the process still dies by it. */
  raise(signal: NodeJS.Signals): void
}

const PROCESS_SIGNAL_TARGET: ProbeSignalTarget = {
  on: (signal, listener) => { process.on(signal, listener) },
  off: (signal, listener) => { process.off(signal, listener) },
  raise: (signal) => { process.kill(process.pid, signal) },
}

/** The buffered stdin bytes without the terminal's replies (or a half-received one). */
function stripTerminalReplies(buffer: string): string {
  return buffer.replace(TERMINAL_REPLY, '').replace(PARTIAL_REPLY_TAIL, '')
}

/**
 * How many bytes at the start of `bytes` form complete UTF-8 characters.
 *
 * A typed multi-byte character can be split across two `data` chunks, so the probe decodes
 * only the complete prefix and holds the remaining 1–3 bytes for the next chunk. The bytes
 * that never complete (the probe timed out mid-character) are handed back to stdin AS BYTES:
 * decoding them with `StringDecoder#end()` would turn the half-character into U+FFFD and
 * inject a replacement character the user never typed. A lone trailing lead byte or a lead
 * byte followed by too few continuations is the incomplete case; a valid 2-, 3- or 4-byte
 * sequence at the tail is complete.
 */
function completeUtf8PrefixLength(bytes: Buffer): number {
  const length = bytes.length
  // Walk back over at most three continuation bytes to find the lead byte of the tail.
  for (let back = 1; back <= Math.min(3, length); back += 1) {
    const byte = bytes[length - back] ?? 0
    if ((byte & 0xc0) === 0x80) continue
    // A lead byte states how many bytes the sequence needs: ASCII 1, 0xC0 2, 0xE0 3, 0xF0 4.
    const expected = byte < 0x80 ? 1 : (byte & 0xe0) === 0xc0 ? 2 : (byte & 0xf0) === 0xe0 ? 3 : (byte & 0xf8) === 0xf0 ? 4 : 1
    return expected > back ? length - back : length
  }
  return length
}

/**
 * Parse a terminal's OSC 11 reply (`\x1b]11;rgb:<r>/<g>/<b>` or urxvt's
 * `rgba:<r>/<g>/<b>/<a>`, terminated by BEL or ST).
 * Terminals report 1–4 hex digits per channel, so each value is scaled from that
 * width to 0–255; the `rgba:` alpha channel is ignored (the background is opaque for
 * luminance purposes). Anything that is not a complete, well-formed reply is `undefined`.
 */
export function parseOsc11Color(reply: string): RgbColor | undefined {
  const match = /\x1b\]11;rgba?:([0-9a-fA-F]{1,4})\/([0-9a-fA-F]{1,4})\/([0-9a-fA-F]{1,4})(?:\/[0-9a-fA-F]{1,4})?(?:\x07|\x1b\\)/.exec(reply)
  if (match === null) return undefined
  const channel = (hex: string | undefined): number => {
    const digits = hex ?? ''
    const max = 16 ** digits.length - 1
    return Math.round((Number.parseInt(digits, 16) / Math.max(1, max)) * 255)
  }
  return { r: channel(match[1]), g: channel(match[2]), b: channel(match[3]) }
}

/** Rec. 601 sRGB luma: a bright background needs the light palette. */
export function isLightRgb(rgb: RgbColor): boolean {
  return 0.299 * rgb.r + 0.587 * rgb.g + 0.114 * rgb.b > 140
}

export interface ProbeThemeOptions {
  stdin?: NodeJS.ReadStream
  stdout?: NodeJS.WriteStream
  timeoutMs?: number
  env?: NodeJS.ProcessEnv
  /** Signal hooks to use instead of the process's own (tests inject a fake). */
  signalTarget?: ProbeSignalTarget
}

/**
 * Ask the terminal for its background colour via OSC 11 (with a DA1 sentinel behind it)
 * and map the reply to a theme. Bounded by `timeoutMs` (default 400 ms) and silent on
 * every failure: a non-TTY, a dumb terminal, a terminal that never answers, or a raw-mode
 * error all yield `undefined` so the caller falls back to `COLORFGBG`, then `dark`.
 *
 * Raw mode is always restored — on the final reply, on the timeout, and from temporary
 * SIGINT/SIGTERM/SIGHUP handlers should a signal land mid-probe — so this must run before
 * Ink takes over stdin. Keys typed while the probe was waiting are put back with
 * `stdin.unshift`, never swallowed.
 *
 * The sentinel matters for the restore point, not just for speed: a terminal that answers
 * both queries sends the DA1 reply (`\x1b[?1;2;4c`) a few milliseconds after the OSC 11
 * one, so restoring cooked mode the instant the OSC 11 reply parsed let the tty echo that
 * trailing reply onto the screen at launch. The probe therefore records the OSC 11 theme,
 * strips that reply, and keeps raw mode + the listener until the DA1 answer lands too (or
 * the timeout expires) — both replies are then stripped before any typed keys are handed
 * back. A terminal that ignores OSC 11 answers DA1 first, which settles at once.
 */
export function probeTerminalTheme(opts: ProbeThemeOptions = {}): Promise<ThemeName | undefined> {
  const stdin = opts.stdin ?? process.stdin
  const stdout = opts.stdout ?? process.stdout
  const timeoutMs = opts.timeoutMs ?? 400
  const env = opts.env ?? process.env
  if (env.TERM === 'dumb') return Promise.resolve(undefined)
  if (stdin?.isTTY !== true || stdout?.isTTY !== true) return Promise.resolve(undefined)
  if (typeof stdin.setRawMode !== 'function') return Promise.resolve(undefined)
  const signalTarget = opts.signalTarget ?? PROCESS_SIGNAL_TARGET
  return new Promise<ThemeName | undefined>((resolve) => {
    let settled = false
    let wasRaw = false
    let wasFlowing = false
    let buffer = ''
    let timer: ReturnType<typeof setTimeout> | undefined
    /** The theme the OSC 11 reply named: held until the trailing DA1 reply lands as well. */
    let pendingTheme: ThemeName | undefined
    /**
     * Undecoded bytes at the tail of stdin: a multi-byte UTF-8 character (a typed emoji, an
     * accented letter) can be split across two `data` chunks, and decoding each chunk on its
     * own would turn each half into U+FFFD replacement characters instead of the character
     * typed. The incomplete tail is held as raw bytes and prepended to the next chunk; if the
     * probe settles while it is still incomplete it is unshifted back onto stdin unchanged,
     * so `stdin` receives the bytes the user's terminal actually sent (never a replacement
     * character the probe invented).
     */
    let trailingBytes: Buffer = Buffer.alloc(0)
    const signalHandlers: Array<[NodeJS.Signals, () => void]> = []

    const restoreTerminal = (): void => {
      // Stop owning stdin before handing anything back: a paused stream keeps unshifted
      // bytes for the next reader instead of emitting them to nobody.
      try {
        if (!wasFlowing) stdin.pause()
      } catch { /* pause is best effort */ }
      try {
        if (!wasRaw) stdin.setRawMode(false)
      } catch { /* restore is best effort; never throw from a probe */ }
    }

    const detachSignals = (): void => {
      for (const [signal, handler] of signalHandlers.splice(0)) {
        try {
          signalTarget.off(signal, handler)
        } catch { /* listener removal is best effort */ }
      }
    }

    const onSignal = (signal: NodeJS.Signals): void => {
      // A signal arrived while the probe held the terminal in raw mode: give the terminal
      // back first, then re-raise so the process still exits by that signal.
      if (timer !== undefined) clearTimeout(timer)
      timer = undefined
      try {
        stdin.off('data', onData)
      } catch { /* listener removal is best effort */ }
      detachSignals()
      restoreTerminal()
      try {
        signalTarget.raise(signal)
      } catch { /* nothing more to do if the re-raise fails */ }
    }

    const onData = (chunk: string | Buffer): void => {
      if (typeof chunk === 'string') {
        // A stream in string mode already decoded its bytes: the pending tail cannot be
        // completed by it, so decode whatever is there before appending the text.
        if (trailingBytes.length > 0) {
          buffer += trailingBytes.toString('utf8')
          trailingBytes = Buffer.alloc(0)
        }
        buffer += chunk
      } else {
        const combined = trailingBytes.length > 0 ? Buffer.concat([trailingBytes, chunk]) : chunk
        const complete = completeUtf8PrefixLength(combined)
        buffer += combined.subarray(0, complete).toString('utf8')
        trailingBytes = complete === combined.length ? Buffer.alloc(0) : Buffer.from(combined.subarray(complete))
      }
      // A reply arrives in one or two chunks; cap the buffer so a chatty terminal
      // cannot grow it without bound while we wait for the terminators.
      if (buffer.length > 8192) buffer = buffer.slice(-8192)
      if (pendingTheme === undefined) {
        const rgb = parseOsc11Color(buffer)
        if (rgb !== undefined) pendingTheme = isLightRgb(rgb) ? 'light' : 'dark'
      }
      // A terminal that ignored OSC 11 still answers the DA1 sentinel: that reply is the
      // last one coming, so the probe can stop there (settling with whatever OSC 11 said,
      // or `undefined` when it was ignored). Until it arrives, the probe keeps raw mode
      // and its listener: the trailing DA1 reply to a terminal that DID answer OSC 11 must
      // not land on a cooked tty, where the line discipline would echo it to the screen.
      const da1Arrived = DA1_REPLY.test(buffer)
      // Strip whichever replies are complete; typed keys and a still-incomplete reply tail
      // stay in the buffer (the tail is dropped at settle).
      if (pendingTheme !== undefined || da1Arrived) buffer = buffer.replace(TERMINAL_REPLY, '')
      if (da1Arrived) settle(pendingTheme)
    }

    const settle = (theme: ThemeName | undefined): void => {
      if (settled) return
      settled = true
      if (timer !== undefined) clearTimeout(timer)
      timer = undefined
      try {
        stdin.off('data', onData)
      } catch { /* listener removal is best effort */ }
      detachSignals()
      restoreTerminal()
      // Whatever the user typed during the probe (a Ctrl+C included) belongs to the TUI,
      // not to the bit bucket: put it back after stripping the terminal's own replies. The
      // undecoded tail is handed back as the raw bytes it was — never flushed through a
      // decoder, which would turn a half-typed multi-byte character into U+FFFD on stdin.
      const leftover = stripTerminalReplies(buffer)
      if ((leftover.length > 0 || trailingBytes.length > 0) && typeof stdin.unshift === 'function') {
        try {
          stdin.unshift(Buffer.concat([Buffer.from(leftover, 'utf8'), trailingBytes]))
        } catch { /* unshift is best effort; never throw from a probe */ }
      }
      resolve(theme)
    }

    try {
      wasRaw = (stdin as { isRaw?: boolean }).isRaw === true
      wasFlowing = stdin.readableFlowing === true
      if (!wasRaw) stdin.setRawMode(true)
      stdin.on('data', onData)
      for (const signal of PROBE_SIGNALS) {
        const handler = (): void => { onSignal(signal) }
        try {
          signalTarget.on(signal, handler)
          signalHandlers.push([signal, handler])
        } catch { /* a platform without this signal just skips it */ }
      }
      // On the timeout, settle with whatever the OSC 11 reply said: a terminal may answer
      // OSC 11 without ever answering DA1, and the theme is still usable.
      timer = setTimeout(() => settle(pendingTheme), Math.max(0, timeoutMs))
      stdout.write(OSC11_QUERY + DA1_QUERY)
    } catch {
      settle(undefined)
    }
  })
}

/** `DSH_TUI_THEME` (case-insensitive `auto` | `dark` | `light`), or `undefined` when unset/invalid. */
export function envThemeOverride(env: NodeJS.ProcessEnv = process.env): ThemePreference | undefined {
  const raw = (env.DSH_TUI_THEME ?? '').trim().toLowerCase()
  return raw === 'auto' || raw === 'dark' || raw === 'light' ? raw : undefined
}

export interface ResolvedTheme {
  preference: ThemePreference
  resolved: ThemeName
  source: 'env' | 'saved' | 'auto'
}

/**
 * Pick the theme that applies now: `DSH_TUI_THEME` beats the saved preference,
 * which beats the default `auto`. An `auto` preference resolves to the probed
 * terminal background, falling back to `detectTheme(env)` (`COLORFGBG` → dark).
 */
export function resolveTheme(
  pref: ThemePreference | undefined,
  detected: ThemeName | undefined,
  env: NodeJS.ProcessEnv = process.env,
): ResolvedTheme {
  const automatic = (preference: ThemePreference): ResolvedTheme => ({
    preference,
    resolved: detected ?? detectTheme(env),
    source: preference === 'auto' ? 'auto' : 'saved',
  })
  const override = envThemeOverride(env)
  if (override !== undefined) {
    return override === 'auto'
      ? { ...automatic('auto'), preference: 'auto', source: 'env' }
      : { preference: override, resolved: override, source: 'env' }
  }
  const saved = pref === 'auto' || pref === 'dark' || pref === 'light' ? pref : undefined
  if (saved !== undefined) {
    return saved === 'auto' ? automatic('auto') : { preference: saved, resolved: saved, source: 'saved' }
  }
  return automatic('auto')
}

export function isDark(p: Palette): boolean {
  return oklch(p.text)[0] > 0.6
}

export function blend(a: string, b: string, t: number): string {
  const u = Math.max(0, Math.min(1, t))
  const x = [1, 3, 5].map(i => Number.parseInt(a.slice(i, i + 2), 16))
  const y = [1, 3, 5].map(i => Number.parseInt(b.slice(i, i + 2), 16))
  return '#' + x.map((value, index) => Math.round(value + ((y[index] ?? 0) - value) * u).toString(16).padStart(2, '0')).join('')
}

function oklch(color: string): [number, number, number] {
  const [r, g, b] = [1, 3, 5].map(i => {
    const value = Number.parseInt(color.slice(i, i + 2), 16) / 255
    return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4
  })
  const l = (0.4122214708 * (r ?? 0) + 0.5363325363 * (g ?? 0) + 0.0514459929 * (b ?? 0)) ** (1 / 3)
  const m = (0.2119034982 * (r ?? 0) + 0.6806995451 * (g ?? 0) + 0.1073969566 * (b ?? 0)) ** (1 / 3)
  const s = (0.0883024619 * (r ?? 0) + 0.2817188376 * (g ?? 0) + 0.6299787005 * (b ?? 0)) ** (1 / 3)
  return [
    0.2104542553 * l + 0.7936177850 * m - 0.0040720468 * s,
    1.9779984951 * l - 2.4285922050 * m + 0.4505937099 * s,
    0.0259040371 * l + 0.7827717662 * m - 0.8086757660 * s,
  ]
}

function hexFromOklch(L: number, C: number, h: number): string | undefined {
  const a = C * Math.cos(h)
  const b = C * Math.sin(h)
  const l = (L + 0.3963377774 * a + 0.2158037573 * b) ** 3
  const m = (L - 0.1055613458 * a - 0.0638541728 * b) ** 3
  const s = (L - 0.0894841775 * a - 1.2914855480 * b) ** 3
  const rgb = [
    4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
    -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
    -0.0041960863 * l - 0.7034186147 * m + 1.7076147010 * s,
  ]
  if (rgb.some(value => value < -1e-4 || value > 1 + 1e-4)) return undefined
  return '#' + rgb.map(value => {
    const v = Math.min(Math.max(value, 0), 1)
    return Math.round(255 * (v <= 0.0031308 ? 12.92 * v : 1.055 * v ** (1 / 2.4) - 0.055)).toString(16).padStart(2, '0')
  }).join('')
}

/** From *grey* (lightness only) to *colour* along that colour's own hue, as FreeHand tints the working dot. */
export function tint(grey: string, colour: string, t: number, lift = 0): string {
  const u = Math.max(0, Math.min(1, t))
  const [l1, c1, h] = oklch(colour)
  const l0 = oklch(grey)[0]
  const L = l0 + (l1 + lift - l0) * u
  let C = c1 * u
  while (C > 0 && hexFromOklch(L, C, h) === undefined) C -= 0.005
  return hexFromOklch(L, Math.max(C, 0), h) ?? blend(grey, colour, u)
}

export function spectrum(p: Palette): string[] {
  return [p.s1, p.s2, p.s3, p.s4, p.s5, p.s6, p.s7, p.s8]
}

export function ramp(stops: string[], t: number): string {
  const u = Math.max(0, Math.min(1, t)) * (stops.length - 1)
  const i = Math.min(Math.floor(u), stops.length - 2)
  return blend(stops[i] ?? '#000000', stops[i + 1] ?? '#000000', u - Math.floor(u))
}

/** Colours for n letters with FreeHand's slow band of light: grey lit toward white (dark) or the text colour (light). */
export function shimmerColors(n: number, secs: number, p: Palette): string[] {
  const peak = isDark(p) ? WHITE : p.text
  const period = Math.max(SWEEP, (n + 8) / 9)
  const centre = ((secs % period) / period) * (n + 8) - 4
  const out: string[] = []
  for (let i = 0; i < n; i++) {
    const lit = Math.max(0, 1 - Math.abs(i - centre) / 5) ** 1.2
    out.push(blend(p.dim, peak, 0.9 * lit))
  }
  return out
}

/** The dsh wordmark in ANSI-shadow block strokes (replaces FreeHand's braille script f). */
export const LOGO_MARK = [
  '██████╗ ███████╗██╗  ██╗',
  '██╔══██╗██╔════╝██║  ██║',
  '██║  ██║███████╗███████║',
  '██║  ██║╚════██║██╔══██║',
  '██████╔╝███████║██║  ██║',
  '╚═════╝ ╚══════╝╚═╝  ╚═╝',
]
export const LOGO_WIDTH = Math.max(...LOGO_MARK.map(row => [...row].length))
export const BRAND_NAME = 'dsh-tui'

export interface LogoCell { ch: string; color?: string }

export function logoRows(p: Palette): LogoCell[][] {
  const stops = spectrum(p)
  const rowSpan = Math.max(1, LOGO_MARK.length - 1)
  return LOGO_MARK.map((row, rowIndex) => {
    const cells: LogoCell[] = []
    ;[...row].forEach((ch, index) => {
      if (ch === ' ') { cells.push({ ch }); return }
      // Spectrum flows across the wordmark with a slight downward drift (FreeHand's ribbon feel).
      const t = 0.88 * (index / Math.max(1, LOGO_WIDTH - 1)) + 0.12 * (rowIndex / rowSpan)
      cells.push({ ch, color: ramp(stops, Math.min(1, t)) })
    })
    for (let i = [...row].length; i < LOGO_WIDTH; i++) cells.push({ ch: ' ' })
    return cells
  })
}

/**
 * Number of quantized gradient stops one banner logo row is drawn with.
 *
 * A unique colour per character turned the six-row wordmark into ~110 single-cell Ink
 * `<Text>` nodes that `mergeSpans` could not coalesce, so Yoga and `string-width` measured
 * every cell individually on the first frame (v0.6.2 P6). Quantizing the ribbon into a
 * handful of bands keeps the spectrum sweep while drawing each row as at most this many
 * spans.
 */
export const LOGO_GRADIENT_STOPS = 8

/**
 * One logo row from {@link logoRows} coalesced into quantized gradient-stop spans.
 *
 * The row's columns are cut into `stops` equal bands across the wordmark width. Each band
 * whose cells carry a colour is painted with the band's representative colour — the colour
 * of the first coloured cell in it, so the gradient still advances evenly across the
 * ribbon — and adjacent cells of one band collapse into a single span. A space has no glyph
 * of its own, so a band's internal spaces ride in the same span as its glyphs (the printed
 * text is unchanged); a band with no coloured cell (a short row's padding) becomes one
 * uncoloured space run. Concatenating the spans reproduces the exact logo text and width
 * of the cells; only the span count drops.
 *
 * @param cells one row of {@link logoRows}
 * @param stops gradient bands across the row (default {@link LOGO_GRADIENT_STOPS})
 */
export function logoRowSpans(cells: readonly LogoCell[], stops: number = LOGO_GRADIENT_STOPS): Span[] {
  const width = cells.length
  if (width === 0) return []
  const bands = Math.max(1, Math.min(Math.floor(stops), width))
  const bandOf = (index: number): number => Math.min(bands - 1, Math.floor((index * bands) / width))
  const bandColor: Array<string | undefined> = new Array(bands).fill(undefined)
  for (let index = 0; index < width; index += 1) {
    const color = cells[index]?.color
    if (color === undefined) continue
    const band = bandOf(index)
    if (bandColor[band] === undefined) bandColor[band] = color
  }
  const spans: Span[] = []
  for (let index = 0; index < width; index += 1) {
    const ch = cells[index]?.ch ?? ' '
    const color = bandColor[bandOf(index)]
    const last = spans[spans.length - 1]
    if (last !== undefined && last.color === color) {
      last.text += ch
      continue
    }
    spans.push(color === undefined ? { text: ch } : { text: ch, color })
  }
  return spans
}
