/** Input editing helpers, following prompt_toolkit's Emacs bindings (freehand's editor). */

export interface EditResult { value: string; position: number }

/** Ctrl-K / kill-line: delete from the cursor to the end of the line; at a newline, delete the newline itself. */
export function killToEndOfLine(value: string, position: number): EditResult {
  const at = Math.max(0, Math.min(position, value.length))
  if (at >= value.length) return { value, position: at }
  if (value[at] === '\n') return { value: value.slice(0, at) + value.slice(at + 1), position: at }
  const lineEnd = value.indexOf('\n', at)
  return { value: value.slice(0, at) + (lineEnd === -1 ? '' : value.slice(lineEnd)), position: at }
}
