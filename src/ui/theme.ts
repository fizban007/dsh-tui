/** Freehand's palette, colour math, and sizes, with a dsh wordmark in place of freehand's braille f. */
export type ThemeName = 'dark' | 'light'

export interface Palette {
  accent: string; text: string; dim: string; rule: string; ok: string; err: string; warn: string
  code: string; shell: string; str: string; num: string
  add_bg: string; del_bg: string; add: string; del: string; band: string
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
    add_bg: '#14361F', del_bg: '#451A20', add: '#7EE2A8', del: '#FFA8B4', band: '#26262B',
  }, '#FFC42E #FF8A2A #FF4A4A #FF4D8D #D43DD0 #7A4DFF #3A78FF #22C3F3'),
  light: spectrumPalette({
    accent: '#6B3FF2', text: '#0B0B0C', dim: '#66666B', rule: '#B4B4AE', ok: '#1A7F37',
    err: '#CF222E', warn: '#8F5F00', code: '#2A5FD1', shell: '#D92A5E', str: '#22723F', num: '#8A5300',
    add_bg: '#DCF3E0', del_bg: '#FBE2E0', add: '#1A7F37', del: '#CF222E', band: '#E9E9E4',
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
export const ELBOW = INDENT

/** Dark unless the terminal's background (COLORFGBG) says light — freehand's fallback without an OSC 11 reply. */
export function detectTheme(env: NodeJS.ProcessEnv = process.env): ThemeName {
  const fgbg = env.COLORFGBG ?? ''
  const background = Number.parseInt(fgbg.split(';').at(-1) ?? '', 10)
  if (Number.isNaN(background)) return 'dark'
  return background === 7 || background === 15 ? 'light' : 'dark'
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

/** From *grey* (lightness only) to *colour* along that colour's own hue, as freehand tints the working dot. */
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

/** Colours for n letters with freehand's slow band of light: grey lit toward white (dark) or the text colour (light). */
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

/** The dsh wordmark in ANSI-shadow block strokes (replaces freehand's braille script f). */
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
export const BRAND_SLOGAN = 'Give the model a freehand!'

export interface LogoCell { ch: string; color?: string }

export function logoRows(p: Palette): LogoCell[][] {
  const stops = spectrum(p)
  const rowSpan = Math.max(1, LOGO_MARK.length - 1)
  return LOGO_MARK.map((row, rowIndex) => {
    const cells: LogoCell[] = []
    ;[...row].forEach((ch, index) => {
      if (ch === ' ') { cells.push({ ch }); return }
      // Spectrum flows across the wordmark with a slight downward drift (freehand's ribbon feel).
      const t = 0.88 * (index / Math.max(1, LOGO_WIDTH - 1)) + 0.12 * (rowIndex / rowSpan)
      cells.push({ ch, color: ramp(stops, Math.min(1, t)) })
    })
    for (let i = [...row].length; i < LOGO_WIDTH; i++) cells.push({ ch: ' ' })
    return cells
  })
}
