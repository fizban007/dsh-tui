/**
 * External `$EDITOR` composer (Ctrl+G): hand the prompt draft to the user's editor and
 * read the result back into the input.
 *
 * The module is deliberately self-contained and defensive. It knows nothing about the UI
 * (the caller supplies `suspend`/`resume` hooks for the terminal) and never throws: a
 * missing editor binary, an editor that exits non-zero, a signal, or a draft deleted from
 * under it all come back as `{ ok: false, error }`, leaving the caller's draft untouched.
 *
 * Ordering matters more than it looks. The draft is read back BEFORE `resume` runs, so a
 * keystroke arriving the instant the editor exits cannot race the read or the input state
 * the caller restores; and the private temp directory is always removed, even on failure.
 */
import { spawn } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { normalizePaste } from './input.js'

/** Characters a backslash escapes inside double quotes (mirrors the shell there). */
const DOUBLE_QUOTE_ESCAPES = new Set(['"', '\\', '$', '`'])

/**
 * Signals a non-raw editor relays when the user presses Ctrl+C / Ctrl+\.
 *
 * The editor shares this process's foreground process group, so the terminal sends the
 * signal to both. Without a listener Node's default action (terminate) would kill the TUI
 * mid-edit and strand the private temp directory; with one it survives while the editor
 * handles the key. The guard stays attached through the child's exit AND one more turn of
 * the event loop, because `kill -INT 0` inside an editor that immediately exits delivers
 * the signal just as the child closes — detaching any earlier would let it land on Node's
 * default handler and kill the TUI after the editor had already returned. Detached in
 * `finally`, so the TUI's own Ctrl+C handling is intact afterwards.
 */
const EDITOR_SWALLOW_SIGNALS: readonly NodeJS.Signals[] = ['SIGINT', 'SIGQUIT']

/** The no-op listener installed for {@link EDITOR_SWALLOW_SIGNALS} while the editor runs. */
function swallowEditorSignal(): void {
  /* the editor owning the terminal decides what Ctrl+C does */
}

/**
 * Private draft directories of editors that are open right now (`/tmp/dsh-tui-edit-*`).
 *
 * The normal path removes its own directory in `finally`; this module-wide set exists for
 * the abnormal exits — a terminating signal or a crash between `mkdtempSync` and the
 * read-back would otherwise strand the user's draft in the temp directory.
 */
const activeEditorDirs = new Set<string>()

/**
 * Editor child processes that are running right now (the ones {@link defaultRun} spawned).
 *
 * A PID-only `SIGTERM`/`SIGHUP` (a process manager, `kill <pid>`) must not leave the editor
 * owning the terminal after this process is gone: the child inherits the tty, so an orphaned
 * `vim` keeps the terminal in raw/alternate-screen state with nobody left to restore it. The
 * TUI's signal path terminates these children before it removes their draft directories.
 */
const activeEditorChildren = new Set<ChildProcess>()

/**
 * Editor children that were already signalled on shutdown but have not exited yet.
 *
 * An editor may ignore `SIGTERM`/`SIGHUP` (`trap '' TERM HUP`), and then a first signal is
 * not enough: these are the children the escalation timer (and the synchronous `exit` sweep
 * of a forced exit) still has to `SIGKILL`. A child leaves this set the moment it closes.
 */
const terminatingEditorChildren = new Set<ChildProcess>()

/** Pending `SIGTERM` → `SIGKILL` escalation timers, one per terminating child. */
const editorEscalationTimers = new Map<ChildProcess, NodeJS.Timeout>()

/** How long a signalled editor child gets to exit before it is `SIGKILL`ed. */
const EDITOR_KILL_GRACE_MS = 500

/** How many external editors are running right now. */
let openEditors = 0

/** True once the one-time `exit` cleanup hook has been installed. */
let exitCleanupInstalled = false

/**
 * Send `signal` to one editor child, best effort: a child that already exited is simply gone.
 *
 * Only the child's own PID is signalled, never its process group. The editor deliberately
 * runs in this process's foreground process group (an ISIG editor such as `code --wait`
 * relies on the terminal delivering it Ctrl+C), so a group kill would hit the TUI itself.
 */
function killEditorChild(child: ChildProcess, signal: NodeJS.Signals): void {
  try {
    child.kill(signal)
  } catch {
    /* the child already exited: nothing left to signal */
  }
}

/** Stop tracking a child that closed: no escalation timer or forced sweep may target it. */
function forgetEditorChild(child: ChildProcess): void {
  activeEditorChildren.delete(child)
  terminatingEditorChildren.delete(child)
  const timer = editorEscalationTimers.get(child)
  if (timer !== undefined) {
    clearTimeout(timer)
    editorEscalationTimers.delete(child)
  }
}

/**
 * The `exit` hook's synchronous `SIGKILL` sweep.
 *
 * `process.exit()` runs `exit` listeners synchronously and then leaves: an unref'd or
 * still-pending escalation timer never fires, so a child that ignored `SIGTERM` would be
 * orphaned on the tty. Killing it here takes effect before the process is gone.
 */
function killExternalEditorsOnExit(): void {
  for (const child of [...terminatingEditorChildren, ...activeEditorChildren]) {
    if (child.pid === undefined) continue
    try {
      // `process.kill` is a plain synchronous syscall: `child.kill` would take the same
      // path, but going straight to the PID keeps the forced sweep independent of the
      // child handle's state.
      process.kill(child.pid, 'SIGKILL')
    } catch {
      /* already gone */
    }
  }
  terminatingEditorChildren.clear()
  activeEditorChildren.clear()
  for (const timer of editorEscalationTimers.values()) clearTimeout(timer)
  editorEscalationTimers.clear()
}

/** Install the `exit` cleanup hooks the first time an editor opens a draft directory. */
function ensureExitCleanupHook(): void {
  if (exitCleanupInstalled) return
  exitCleanupInstalled = true
  try {
    process.on('exit', cleanupExternalEditorTempDirs)
    process.on('exit', killExternalEditorsOnExit)
  } catch {
    /* a platform without an exit event relies on the signal handlers instead */
  }
}

/**
 * Remove every temp draft directory an editor still has open.
 *
 * Idempotent and never throws: the `exit` hook and a terminating signal (or a test) may
 * both call it for the same directory, and a directory that cannot be deleted must never
 * block an exit.
 */
export function cleanupExternalEditorTempDirs(): void {
  for (const dir of [...activeEditorDirs]) {
    try {
      rmSync(dir, { recursive: true, force: true })
      activeEditorDirs.delete(dir)
    } catch {
      /* best effort: an undeletable temp dir never blocks an exit */
    }
  }
}

/** How {@link terminateExternalEditors} signals editor children. */
export interface TerminateExternalEditorsOptions {
  /**
   * Skip the grace period and `SIGKILL` immediately — the forced-exit path (a second fatal
   * signal, `process.exit`) where no timer will ever get a chance to fire.
   */
  force?: boolean
  /** Grace between the first signal and the `SIGKILL` escalation (default 500 ms). */
  graceMs?: number
}

/**
 * Terminate every external editor child that is still running, escalating to `SIGKILL`.
 *
 * Called from the TUI's shutdown path BEFORE {@link cleanupExternalEditorTempDirs}: an
 * editor still holding the terminal would otherwise outlive this process, keep the tty in
 * raw/alternate-screen mode and keep editing a draft that is about to be deleted.
 *
 * The first signal is `SIGTERM` by default, which a shell-like editor can trap and ignore
 * (`trap '' TERM HUP`); a timeout then escalates that still-live child to `SIGKILL`, and the
 * `exit` hook ({@link killExternalEditorsOnExit}) runs the same `SIGKILL` synchronously if
 * the process leaves before the timer fires. `force: true` skips the grace entirely, for the
 * hard-exit path where the process is about to vanish. Every child is moved out of the live
 * set as it is signalled, so a second call never re-signals a reused PID; best effort, never
 * throws (a child that already exited is simply gone).
 */
export function terminateExternalEditors(
  signal: NodeJS.Signals = 'SIGTERM',
  options: TerminateExternalEditorsOptions = {},
): void {
  const graceMs = Math.max(0, Math.floor(options.graceMs ?? EDITOR_KILL_GRACE_MS))
  const force = options.force === true || signal === 'SIGKILL'
  const targets = new Set<ChildProcess>([...activeEditorChildren, ...terminatingEditorChildren])
  for (const child of targets) {
    activeEditorChildren.delete(child)
    if (force) {
      // Forced exit: no timer will fire after this, so sweep the child right now.
      terminatingEditorChildren.delete(child)
      const timer = editorEscalationTimers.get(child)
      if (timer !== undefined) {
        clearTimeout(timer)
        editorEscalationTimers.delete(child)
      }
      killEditorChild(child, 'SIGKILL')
      continue
    }
    terminatingEditorChildren.add(child)
    killEditorChild(child, signal)
    if (editorEscalationTimers.has(child)) continue
    const timer = setTimeout(() => {
      editorEscalationTimers.delete(child)
      // The child may have exited and been reaped while the timer was pending: only a child
      // still tracked as terminating is escalated (a closed child is forgotten by then, so
      // its PID can never be signalled after reuse).
      if (!terminatingEditorChildren.has(child)) return
      terminatingEditorChildren.delete(child)
      killEditorChild(child, 'SIGKILL')
    }, graceMs)
    // The escalation never holds the process open on its own: a forced exit kills
    // synchronously through the `exit` hook instead.
    timer.unref?.()
    editorEscalationTimers.set(child, timer)
  }
}

/**
 * Whether an external editor currently owns the terminal (Ctrl+G, `code --wait`, …).
 *
 * An ISIG editor (`code --wait`, `sublime -w`) shares this process's foreground process
 * group, so a Ctrl+C inside it sends SIGINT to the TUI as well: while this is true the
 * TUI ignores SIGINT and leaves the editor to decide what the key means.
 */
export function isExternalEditorOpen(): boolean {
  return openEditors > 0
}

/**
 * Split a shell-style command line into argv (`$EDITOR="code --wait"`).
 *
 * Honours single quotes (fully literal, backslashes included), double quotes (backslash
 * escapes `"`, `\`, `$` and a backtick; anything else keeps its backslash, so a Windows
 * path survives), and backslash escapes outside single quotes. An unterminated quote is
 * lenient: what was parsed so far is returned rather than an error.
 */
export function splitCommandLine(commandLine: string): string[] {
  const argv: string[] = []
  let current = ''
  let started = false
  let quote: '"' | "'" | undefined
  for (let index = 0; index < commandLine.length; index += 1) {
    const ch = commandLine[index] ?? ''
    if (quote === "'") {
      if (ch === "'") {
        quote = undefined
        continue
      }
      current += ch
      continue
    }
    if (quote === '"') {
      if (ch === '"') {
        quote = undefined
        continue
      }
      if (ch === '\\') {
        const next = commandLine[index + 1]
        if (next !== undefined && DOUBLE_QUOTE_ESCAPES.has(next)) {
          current += next
          index += 1
          continue
        }
      }
      current += ch
      continue
    }
    if (ch === "'" || ch === '"') {
      quote = ch
      started = true
      continue
    }
    if (ch === '\\') {
      const next = commandLine[index + 1]
      started = true
      if (next === undefined) {
        // A trailing backslash names a literal backslash rather than swallowing the end.
        current += '\\'
        continue
      }
      current += next
      index += 1
      continue
    }
    if (/\s/.test(ch)) {
      if (started) {
        argv.push(current)
        current = ''
        started = false
      }
      continue
    }
    current += ch
    started = true
  }
  if (started) argv.push(current)
  return argv
}

/**
 * The editor command to run: `$VISUAL`, then `$EDITOR`, then `vi`. A blank value (or one
 * that parses to nothing — `""`) falls through to the next candidate.
 */
export function resolveEditor(env: NodeJS.ProcessEnv = process.env): string[] {
  for (const key of ['VISUAL', 'EDITOR'] as const) {
    const raw = env[key]
    if (typeof raw !== 'string' || raw.trim().length === 0) continue
    const argv = splitCommandLine(raw)
    const command = argv[0]
    if (command !== undefined && command.length > 0) return argv
  }
  return ['vi']
}

/** What {@link editInExternalEditor} reports back to the composer. */
export type EditorResult =
  | { ok: true; text: string; changed: boolean; editor: string }
  | { ok: false; error: string; editor?: string }

/** Options for the injected editor runner: where it runs and with which environment. */
export interface EditorRunOptions {
  cwd?: string
  env?: NodeJS.ProcessEnv
}

/** What one editor invocation produced, mirroring a child process's exit outcome. */
export interface EditorRunResult {
  status: number | null
  signal: string | null
  error?: Error
}

export interface EditInEditorOptions {
  /** Working directory the editor is started in (the session's cwd). */
  cwd?: string
  /** Environment used to resolve `$VISUAL`/`$EDITOR` and passed to the editor. */
  env?: NodeJS.ProcessEnv
  /** Called right before the editor takes the terminal (leave the alt screen, raw mode…). */
  suspend?: () => void
  /** Called once the draft has been read back and the temp dir removed. */
  resume?: () => void
  /** Startup seam: tests inject a fake editor instead of spawning one (sync or async). */
  run?: (command: string, args: string[], opts: EditorRunOptions) => EditorRunResult | Promise<EditorRunResult>
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * The default runner: the editor owns the terminal (`stdio: 'inherit'`).
 *
 * Asynchronous on purpose. A blocking `spawnSync` freezes this process's event loop for
 * the whole editing session, which means: (1) signals the editor relays (Ctrl+C in vim
 * reaches this process too) are queued until it returns, long after any guard could have
 * been lowered — Node then terminates on the stale signal; (2) the deferred raw-mode
 * teardown Ink queues when the TUI suspends never runs, so the editor inherits a raw
 * terminal and every key it reads is swallowed. Spawning and awaiting `close` lets both
 * happen while the editor is still running.
 */
function defaultRun(command: string, args: string[], opts: EditorRunOptions): Promise<EditorRunResult> {
  return new Promise<EditorRunResult>((resolve) => {
    let settled = false
    const finish = (result: EditorRunResult): void => {
      if (settled) return
      settled = true
      resolve(result)
    }
    try {
      const child = spawn(command, args, {
        stdio: 'inherit',
        ...(opts.cwd === undefined ? {} : { cwd: opts.cwd }),
        ...(opts.env === undefined ? {} : { env: opts.env }),
      })
      // Track the live child so a terminating signal can take the editor down with us, and
      // stop tracking it the moment it exits either way (a settled editor is not ours to
      // signal later — its PID may be reused).
      activeEditorChildren.add(child)
      child.once('error', (error) => {
        forgetEditorChild(child)
        finish({ status: null, signal: null, error })
      })
      child.once('close', (code, signal) => {
        forgetEditorChild(child)
        finish({ status: code, signal: signal ?? null })
      })
    } catch (error) {
      finish({ status: null, signal: null, error: error instanceof Error ? error : new Error(String(error)) })
    }
  })
}

/**
 * Wait one turn of the event loop (the check phase) so a signal delivered at the same
 * moment the child exited reaches the still-attached guard instead of Node's default
 * terminate action. Never rejects and costs one tick.
 */
function settleTick(): Promise<void> {
  return new Promise<void>((resolve) => { setImmediate(resolve) })
}

/**
 * Drop the ONE trailing newline editors append on save.
 *
 * vim and nano finish the file with `\n` whether or not the draft ended in one; keeping
 * it would leave a stray empty line in the prompt. The newline is only dropped when the
 * draft did not end in one (or was empty, where the editor's own final newline is never
 * the user's intent): every other newline, including an intentionally added blank line
 * (`hello\n\n` → `hello\n`), stays intact.
 */
function trimEditorNewline(text: string, initialText: string): string {
  if (!text.endsWith('\n')) return text
  if (initialText.length === 0 || !initialText.endsWith('\n')) return text.slice(0, -1)
  return text
}

/**
 * Open `initialText` in the user's editor and return the edited draft.
 *
 * Never rejects: any failure (editor missing, non-zero exit, killed by a signal, a draft
 * that vanished) comes back as `{ ok: false, error, editor }`. `suspend` and `resume` are
 * always paired — `resume` runs in `finally`, after the draft has been read back and the
 * private temp directory removed — so the terminal is never left suspended.
 *
 * Asynchronous so the event loop keeps running while the editor owns the terminal: the
 * SIGINT/SIGQUIT guard can actually receive signals then, and Ink's suspended-input state
 * (cooked mode for the editor) takes effect.
 */
export async function editInExternalEditor(initialText: string, opts: EditInEditorOptions = {}): Promise<EditorResult> {
  const [command, ...args] = resolveEditor(opts.env)
  const editor = basename(command ?? '') || 'editor'
  let dir: string | undefined
  let suspended = false
  let edited: string | undefined
  /** Signals whose no-op listener is currently attached (detached in `finally`). */
  const swallowed: NodeJS.Signals[] = []
  try {
    dir = mkdtempSync(join(tmpdir(), 'dsh-tui-edit-'))
    // Track the directory and the open editor from the very first moment the draft exists:
    // a terminating signal (or a crash) before `finally` can then still remove it, and the
    // TUI knows an ISIG editor owns the terminal (so it ignores a relayed SIGINT).
    activeEditorDirs.add(dir)
    openEditors += 1
    ensureExitCleanupHook()
    try {
      chmodSync(dir, 0o700)
    } catch {
      /* best effort: mkdtemp already makes a private directory under a sane umask */
    }
    const file = join(dir, 'draft.md')
    writeFileSync(file, initialText, { encoding: 'utf8', mode: 0o600 })
    opts.suspend?.()
    suspended = true
    const run = opts.run ?? defaultRun
    // Swallow SIGINT/SIGQUIT while the editor owns the terminal: a Ctrl+C inside vim or
    // nano must not kill this process (and leak `dir`) before the editor exits.
    for (const signal of EDITOR_SWALLOW_SIGNALS) {
      try {
        process.on(signal, swallowEditorSignal)
        swallowed.push(signal)
      } catch {
        /* a platform without this signal just skips it */
      }
    }
    const outcome = await run(command ?? 'vi', [...args, file], {
      ...(opts.cwd === undefined ? {} : { cwd: opts.cwd }),
      ...(opts.env === undefined ? {} : { env: opts.env }),
    })
    if (outcome.error !== undefined) {
      return { ok: false, error: messageOf(outcome.error), editor }
    }
    if (typeof outcome.signal === 'string' && outcome.signal.length > 0) {
      return { ok: false, error: `editor terminated by ${outcome.signal}`, editor }
    }
    if (outcome.status !== 0) {
      return {
        ok: false,
        error: outcome.status === null ? 'editor did not exit cleanly' : `editor exited with status ${outcome.status}`,
        editor,
      }
    }
    // Read back BEFORE `resume` (in `finally`): the screen comes back only once the new
    // draft is in hand, so a keystroke typed the instant the editor exits cannot race it.
    edited = readFileSync(file, 'utf8')
  } catch (error) {
    return { ok: false, error: messageOf(error), editor }
  } finally {
    // Hold the signal guard through one more turn of the event loop before detaching: a
    // `kill -INT 0` from inside an editor that exits at once (or a Ctrl+C racing its exit)
    // is delivered in that window, and detaching first would let Node's default handler
    // terminate the TUI after the editor had already returned. Skipped when nothing was
    // attached (the guard never armed, e.g. `suspend` threw).
    if (swallowed.length > 0) await settleTick()
    // Detach the signal guard now: the TUI's own Ctrl+C handling resumes with `resume`.
    for (const signal of swallowed) {
      try {
        process.off(signal, swallowEditorSignal)
      } catch {
        /* listener removal is best effort; never fail an edit over it */
      }
    }
    if (dir !== undefined) {
      try {
        rmSync(dir, { recursive: true, force: true })
      } catch {
        /* a temp dir that will not delete must not hide the edit's result */
      }
      // Gone (or beyond deleting): stop tracking it so an `exit` never retries it.
      activeEditorDirs.delete(dir)
    }
    if (suspended) {
      try {
        opts.resume?.()
      } catch {
        /* the terminal restore is the caller's problem; never lose the draft over it */
      }
    }
    // The editor is closed: a SIGINT from here on is the TUI's own Ctrl+C again.
    if (dir !== undefined) openEditors = Math.max(0, openEditors - 1)
  }
  const before = normalizePaste(initialText)
  const text = trimEditorNewline(normalizePaste(edited ?? ''), before)
  return { ok: true, text, changed: text !== before, editor }
}
