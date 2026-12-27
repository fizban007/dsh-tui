/**
 * Native clipboard tool detection for `dst doctor` (and any future clipboard helper).
 *
 * The TUI copies selected text and `/copy` replies through the OSC 52 terminal escape,
 * which works over SSH and tmux without a local clipboard binary. A native helper
 * (`wl-copy`, `xclip`, `xsel` or `pbcopy`) is still useful to report when present; the
 * detection is pure and takes an injectable lookup so tests never touch the host PATH.
 */

/** Native clipboard tools checked in order, covering Wayland, X11 and macOS. */
export const CLIPBOARD_TOOLS = ['wl-copy', 'xclip', 'xsel', 'pbcopy'] as const

/** One clipboard capability result. */
export type ClipboardDetection =
  | { kind: 'native'; command: string; path: string }
  | { kind: 'osc52' }

/**
 * Detect the first native clipboard tool on PATH, or report the OSC 52 fallback.
 *
 * @param findExecutable lookup for a command name, returning its absolute path or undefined
 */
export function detectClipboardTool(
  findExecutable: (command: string) => string | undefined,
): ClipboardDetection {
  for (const command of CLIPBOARD_TOOLS) {
    let found: string | undefined
    try {
      found = findExecutable(command)
    } catch {
      found = undefined
    }
    if (typeof found === 'string' && found.length > 0) return { kind: 'native', command, path: found }
  }
  return { kind: 'osc52' }
}
