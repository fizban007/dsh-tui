/**
 * Process-wide "the TUI is shutting down" flag.
 *
 * The entry point (`src/tui.tsx`) sets it the moment a fatal signal starts a clean shutdown
 * (or the normal exit teardown begins). `App`'s external-editor handover (`openExternalEditor`)
 * reads it in `resume()`: a `SIGTERM`/`SIGHUP` arriving while `$EDITOR` owns the terminal
 * tears the alt screen down and exits the process, so putting the terminal back — re-entering
 * the alternate screen (`1049h`), re-enabling mouse/bracketed-paste reporting, repainting —
 * would undo that shutdown and leave the user's terminal on the alternate screen after the
 * process is gone.
 *
 * Lives in its own module because `tui.tsx` imports `App.tsx`: `App` cannot import the entry
 * point back without a cycle.
 */

let tuiExiting = false

/** Mark the TUI as shutting down (idempotent). */
export function markTuiExiting(): void {
  tuiExiting = true
}

/** Whether the TUI has begun shutting down; once true it never clears in normal operation. */
export function isTuiExiting(): boolean {
  return tuiExiting
}

/**
 * Clear the flag for the next TUI in the same process (tests mount several `App`s, and a
 * real process runs one TUI per invocation).
 */
export function resetTuiExiting(): void {
  tuiExiting = false
}
