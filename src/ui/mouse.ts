/** SGR mouse sequences (xterm 1006), decoded the way pi-tui parses them. */
export interface SgrMouseEvent {
  /** Raw xterm button code: low 2 bits button (0 left, 1 middle, 2 right), 4 shift, 8 alt, 16 ctrl, 32 motion, 64 wheel. */
  button: number
  /** Zero-based column. */
  x: number
  /** Zero-based row. */
  y: number
  /** True for the SGR release final byte `m`. */
  release: boolean
}

/** Parse one chunk of SGR (and legacy X10) mouse reports; undefined unless the whole chunk is mouse input. */
export function parseMouseChunk(chunk: string): SgrMouseEvent[] | undefined {
  if (!chunk.includes('\x1b[')) return undefined
  const events: SgrMouseEvent[] = []
  let consumed = 0
  const pattern = /\x1b\[<(\d+);(\d+);(\d+)([Mm])/g
  let match: RegExpExecArray | null
  while ((match = pattern.exec(chunk)) !== null) {
    consumed += match[0].length
    events.push({
      button: Number.parseInt(match[1] ?? '0', 10),
      x: Number.parseInt(match[2] ?? '1', 10) - 1,
      y: Number.parseInt(match[3] ?? '1', 10) - 1,
      release: match[4] === 'm',
    })
  }
  if (events.length === 0 && chunk.length === 6 && chunk.startsWith('\x1b[M')) {
    const button = chunk.charCodeAt(3) - 32
    return [{ button, x: chunk.charCodeAt(4) - 33, y: chunk.charCodeAt(5) - 33, release: false }]
  }
  if (events.length === 0 || consumed !== chunk.length) return undefined
  return events
}

/** -1 for wheel up, +1 for wheel down, undefined for anything else (pi's parseWheelEvent). */
export function wheelDirection(button: number): -1 | 1 | undefined {
  if ((button & 64) === 0) return undefined
  const direction = button & 3
  if (direction === 0) return -1
  if (direction === 1) return 1
  return undefined
}

export function isMotion(event: SgrMouseEvent): boolean {
  return (event.button & 32) !== 0
}

export function isLeftButton(event: SgrMouseEvent): boolean {
  return (event.button & 3) === 0
}
