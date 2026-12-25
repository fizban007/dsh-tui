import { execFileSync } from 'node:child_process'
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import {
  cleanupExternalEditorTempDirs,
  editInExternalEditor,
  isExternalEditorOpen,
  resolveEditor,
  splitCommandLine,
  terminateExternalEditors,
  type EditInEditorOptions,
  type EditorResult,
  type EditorRunOptions,
  type EditorRunResult,
} from '../src/core/editor.js'

const previousUmask = process.umask(0o022)
const temps: string[] = []

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-tui-editor-'))
  temps.push(dir)
  return dir
}

afterEach(() => {
  process.umask(previousUmask)
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true })
})

interface EditorCall {
  command: string
  args: string[]
  opts: EditorRunOptions
  /** The draft as the editor saw it. */
  draft: string
  mode: number
  dirMode: number
  file: string
}

/** A fake editor binary: records the call, then runs `write` against the draft file. */
function fakeEditor(
  write: (file: string) => void,
  outcome: EditorRunResult = { status: 0, signal: null },
  after?: (file: string) => void,
): { run: NonNullable<EditInEditorOptions['run']>; calls: EditorCall[] } {
  const calls: EditorCall[] = []
  const run = (command: string, args: string[], opts: EditorRunOptions): EditorRunResult => {
    const file = args[args.length - 1] ?? ''
    const draft = readFileSync(file, 'utf8')
    calls.push({
      command,
      args,
      opts,
      draft,
      mode: statSync(file).mode & 0o777,
      dirMode: statSync(dirname(file)).mode & 0o777,
      file,
    })
    write(file)
    after?.(file)
    return outcome
  }
  return { run, calls }
}

/** Run the composer with `written` as the editor's saved draft. */
async function edited(initial: string, written: string, env: NodeJS.ProcessEnv = { EDITOR: 'vi' }): Promise<EditorResult> {
  const fake = fakeEditor(file => { writeFileSync(file, written, 'utf8') })
  return await editInExternalEditor(initial, { env, run: fake.run })
}

describe('splitCommandLine', () => {
  it('splits plain commands and their flags', () => {
    expect(splitCommandLine('code --wait')).toEqual(['code', '--wait'])
    expect(splitCommandLine('nvim -f')).toEqual(['nvim', '-f'])
    expect(splitCommandLine('  code   --wait  --new-window  ')).toEqual(['code', '--wait', '--new-window'])
    expect(splitCommandLine('ed')).toEqual(['ed'])
  })

  it('honours double quotes, keeping a Windows path backslash intact', () => {
    expect(splitCommandLine('"my editor" --wait')).toEqual(['my editor', '--wait'])
    expect(splitCommandLine('"C:\\Program Files\\ed" -w')).toEqual(['C:\\Program Files\\ed', '-w'])
    // Only a quote, backslash, dollar or backtick is escaped inside double quotes.
    expect(splitCommandLine('"say \\"hi\\""')).toEqual(['say "hi"'])
    expect(splitCommandLine('"a\\\\b"')).toEqual(['a\\b'])
  })

  it('honours single quotes literally (backslashes included)', () => {
    expect(splitCommandLine("'my editor' -x")).toEqual(['my editor', '-x'])
    expect(splitCommandLine("'C:\\Program Files\\ed' -w")).toEqual(['C:\\Program Files\\ed', '-w'])
    expect(splitCommandLine("'a \"b\" c'")).toEqual(['a "b" c'])
  })

  it('honours backslash escapes outside single quotes', () => {
    expect(splitCommandLine('my\\ editor --wait')).toEqual(['my editor', '--wait'])
    expect(splitCommandLine('ed\\ \\-x')).toEqual(['ed -x'])
    // A trailing backslash is a literal backslash rather than eating the end.
    expect(splitCommandLine('ed\\')).toEqual(['ed\\'])
  })

  it('keeps empty quoted tokens and returns nothing for blank input', () => {
    expect(splitCommandLine('')).toEqual([])
    expect(splitCommandLine('   ')).toEqual([])
    expect(splitCommandLine("'' --x")).toEqual(['', '--x'])
    expect(splitCommandLine('--x ""')).toEqual(['--x', ''])
  })

  it('is lenient with an unterminated quote', () => {
    expect(splitCommandLine('"my editor --wait')).toEqual(['my editor --wait'])
    expect(splitCommandLine("'oops")).toEqual(['oops'])
  })
})

describe('resolveEditor', () => {
  it('falls back to vi when neither VISUAL nor EDITOR is set', () => {
    expect(resolveEditor({})).toEqual(['vi'])
    expect(resolveEditor({ EDITOR: '' })).toEqual(['vi'])
    expect(resolveEditor({ EDITOR: '   ', VISUAL: '\t' })).toEqual(['vi'])
  })

  it('parses $EDITOR into argv', () => {
    expect(resolveEditor({ EDITOR: 'code --wait' })).toEqual(['code', '--wait'])
    expect(resolveEditor({ EDITOR: '"my editor" --wait' })).toEqual(['my editor', '--wait'])
  })

  it('prefers $VISUAL over $EDITOR', () => {
    expect(resolveEditor({ VISUAL: 'nvim', EDITOR: 'code --wait' })).toEqual(['nvim'])
    expect(resolveEditor({ VISUAL: 'code --wait', EDITOR: 'vi' })).toEqual(['code', '--wait'])
  })

  it('falls through a blank or empty $VISUAL to $EDITOR', () => {
    expect(resolveEditor({ VISUAL: '   ', EDITOR: 'nano' })).toEqual(['nano'])
    expect(resolveEditor({ VISUAL: '""', EDITOR: 'nano' })).toEqual(['nano'])
    expect(resolveEditor({ VISUAL: '', EDITOR: '' })).toEqual(['vi'])
  })
})

describe('editInExternalEditor', () => {
  it('writes a private 0600 draft, runs the parsed editor on it, and returns the edit', async () => {
    const cwd = tempDir()
    const env: NodeJS.ProcessEnv = { EDITOR: 'code --wait' }
    const fake = fakeEditor(file => { writeFileSync(file, 'hello world\n', 'utf8') })
    const result = await editInExternalEditor('hello', { cwd, env, run: fake.run })

    expect(result).toEqual({ ok: true, text: 'hello world', changed: true, editor: 'code' })
    const call = fake.calls[0]
    expect(call?.command).toBe('code')
    expect(call?.args.slice(0, -1)).toEqual(['--wait'])
    expect(basename(call?.file ?? '')).toBe('draft.md')
    // The editor saw the draft exactly as the composer held it.
    expect(call?.draft).toBe('hello')
    expect(call?.mode).toBe(0o600)
    expect(call?.dirMode).toBe(0o700)
    expect(call?.opts.cwd).toBe(cwd)
    expect(call?.opts.env).toBe(env)
    // The private temp dir is gone once the call returns.
    expect(existsSync(dirname(call?.file ?? ''))).toBe(false)
  })

  it('suspends before running, cleans up, reads back, and resumes last', async () => {
    const events: string[] = []
    let file = ''
    const fake = fakeEditor(
      path => { writeFileSync(path, 'edited', 'utf8') },
      { status: 0, signal: null },
      path => { file = path; events.push(`run:${existsSync(path)}`) },
    )
    const result = await editInExternalEditor('draft', {
      env: { EDITOR: 'vi' },
      suspend: () => { events.push('suspend') },
      resume: () => { events.push(`resume:${existsSync(file)}`) },
      run: fake.run,
    })
    expect(result).toEqual({ ok: true, text: 'edited', changed: true, editor: 'vi' })
    // Suspend first, the editor runs on the draft, then the temp dir is removed before
    // the screen comes back — the read-back happened while the dir was still there.
    expect(events).toEqual(['suspend', 'run:true', 'resume:false'])
  })

  it('reports an unchanged draft when the editor saved the same text', async () => {
    expect(await edited('hello', 'hello')).toEqual({ ok: true, text: 'hello', changed: false, editor: 'vi' })
    // A CRLF rewrite is not an edit: line endings are normalized before comparing.
    expect(await edited('a\nb', 'a\r\nb\r\n')).toEqual({ ok: true, text: 'a\nb', changed: false, editor: 'vi' })
  })

  it('drops the single newline an editor appends on save, keeping intentional ones', async () => {
    // Empty draft: vim saving `hello\n` leaves `hello`, not a stray empty line.
    expect(await edited('', 'hello\n')).toEqual({ ok: true, text: 'hello', changed: true, editor: 'vi' })
    // Only one newline is dropped: a deliberately added blank line survives.
    expect(await edited('', 'hello\n\n')).toEqual({ ok: true, text: 'hello\n', changed: true, editor: 'vi' })
    expect(await edited('hello', 'hello\n')).toEqual({ ok: true, text: 'hello', changed: false, editor: 'vi' })
    expect(await edited('hello', 'hello\n\n')).toEqual({ ok: true, text: 'hello\n', changed: true, editor: 'vi' })
    // A draft that already ended in a newline is left alone entirely.
    expect(await edited('hello\n', 'hello\n')).toEqual({ ok: true, text: 'hello\n', changed: false, editor: 'vi' })
    expect(await edited('hello\n', 'hello\n\n')).toEqual({ ok: true, text: 'hello\n\n', changed: true, editor: 'vi' })
    // No trailing newline at all: nothing to drop.
    expect(await edited('hi', 'bye')).toEqual({ ok: true, text: 'bye', changed: true, editor: 'vi' })
    expect(await edited('', 'one\ntwo\n')).toEqual({ ok: true, text: 'one\ntwo', changed: true, editor: 'vi' })
  })

  it('labels the editor by its basename and passes the parsed command line through', async () => {
    const fake = fakeEditor(
      file => { writeFileSync(file, 'x', 'utf8') },
      { status: 1, signal: null },
    )
    const result = await editInExternalEditor('draft', { env: { EDITOR: '/opt/tools/my-editor --flag' }, run: fake.run })
    expect(fake.calls[0]?.command).toBe('/opt/tools/my-editor')
    expect(fake.calls[0]?.args.slice(0, -1)).toEqual(['--flag'])
    expect(result).toEqual({ ok: false, error: 'editor exited with status 1', editor: 'my-editor' })
  })

  it('reports a non-zero exit, a signal and a spawn error without throwing', async () => {
    const exitTwo = fakeEditor(() => {}, { status: 2, signal: null })
    expect(await editInExternalEditor('draft', { env: { EDITOR: 'code' }, run: exitTwo.run }))
      .toEqual({ ok: false, error: 'editor exited with status 2', editor: 'code' })

    const killed = fakeEditor(() => {}, { status: null, signal: 'SIGTERM' })
    expect(await editInExternalEditor('draft', { env: { EDITOR: 'vi' }, run: killed.run }))
      .toEqual({ ok: false, error: 'editor terminated by SIGTERM', editor: 'vi' })

    const noStatus = fakeEditor(() => {}, { status: null, signal: null })
    expect(await editInExternalEditor('draft', { env: { EDITOR: 'vi' }, run: noStatus.run }))
      .toEqual({ ok: false, error: 'editor did not exit cleanly', editor: 'vi' })

    const spawnFailed = fakeEditor(() => {}, {
      status: null,
      signal: null,
      error: new Error('spawnSync code ENOENT'),
    })
    expect(await editInExternalEditor('draft', { env: { EDITOR: 'code' }, run: spawnFailed.run }))
      .toEqual({ ok: false, error: 'spawnSync code ENOENT', editor: 'code' })
  })

  it('resumes and removes the temp dir after a failed editor run', async () => {
    const events: string[] = []
    let file = ''
    const fake = fakeEditor(
      () => {},
      { status: 1, signal: null },
      path => { file = path },
    )
    const result = await editInExternalEditor('draft', {
      env: { EDITOR: 'vi' },
      suspend: () => { events.push('suspend') },
      resume: () => { events.push(`resume:${existsSync(file)}`) },
      run: fake.run,
    })
    expect(result.ok).toBe(false)
    expect(events).toEqual(['suspend', 'resume:false'])
  })

  it('fails cleanly when the editor deletes the draft or resume throws', async () => {
    const gone = fakeEditor(file => { unlinkSync(file) })
    const missing = await editInExternalEditor('draft', { env: { EDITOR: 'vi' }, run: gone.run })
    expect(missing.ok).toBe(false)
    if (!missing.ok) {
      expect(missing.editor).toBe('vi')
      expect(missing.error).toMatch(/ENOENT/)
    }
    // Even with a broken resume hook the edited draft still comes back.
    const fake = fakeEditor(file => { writeFileSync(file, 'kept', 'utf8') })
    const kept = await editInExternalEditor('draft', {
      env: { EDITOR: 'vi' },
      resume: () => { throw new Error('terminal restore failed') },
      run: fake.run,
    })
    expect(kept).toEqual({ ok: true, text: 'kept', changed: true, editor: 'vi' })
  })

  it('does not run or resume when suspend itself throws', async () => {
    const fake = fakeEditor(() => {})
    let resumed = 0
    const result = await editInExternalEditor('draft', {
      env: { EDITOR: 'vi' },
      suspend: () => { throw new Error('no tty') },
      resume: () => { resumed += 1 },
      run: fake.run,
    })
    expect(result).toEqual({ ok: false, error: 'no tty', editor: 'vi' })
    expect(fake.calls).toHaveLength(0)
    expect(resumed).toBe(0)
  })

  it('swallows SIGINT/SIGQUIT while the editor runs, even when it fails, and detaches them afterwards', async () => {
    const counts = (): { int: number; quit: number } => ({
      int: process.listenerCount('SIGINT'),
      quit: process.listenerCount('SIGQUIT'),
    })
    for (const outcome of [{ status: 0, signal: null }, { status: 1, signal: null }] as EditorRunResult[]) {
      const baseline = counts()
      let during = { int: 0, quit: 0 }
      const fake = fakeEditor(
        file => { writeFileSync(file, 'edited', 'utf8') },
        outcome,
        () => { during = counts() },
      )
      const result = await editInExternalEditor('draft', { env: { EDITOR: 'vi' }, run: fake.run })
      expect(result.ok).toBe(outcome.status === 0)
      // Ctrl+C inside a non-raw editor reaches this process too: with a listener attached
      // Node keeps running instead of dying (and leaking the temp dir) mid-edit.
      expect(during.int).toBe(baseline.int + 1)
      expect(during.quit).toBe(baseline.quit + 1)
      // The guard is detached again once the editor has returned.
      expect(counts()).toEqual(baseline)
    }
    // A runner that throws must not leave the listeners (or the temp dir) behind either.
    const baseline = counts()
    let during = { int: 0, quit: 0 }
    let file = ''
    const result = await editInExternalEditor('draft', {
      env: { EDITOR: 'vi' },
      run: (_command, args) => {
        file = args[args.length - 1] ?? ''
        during = counts()
        throw new Error('editor crashed')
      },
    })
    expect(result).toEqual({ ok: false, error: 'editor crashed', editor: 'vi' })
    expect(during.int).toBe(baseline.int + 1)
    expect(during.quit).toBe(baseline.quit + 1)
    expect(counts()).toEqual(baseline)
    expect(file.length).toBeGreaterThan(0)
    expect(existsSync(dirname(file))).toBe(false)
  })

  it('resolves $VISUAL first when no run seam is injected', async () => {
    // A missing binary exercises the real async spawn path: no rejection, a clean failure report.
    const result = await editInExternalEditor('draft', {
      cwd: tempDir(),
      env: { VISUAL: 'dsh-tui-no-such-editor-xyz', EDITOR: 'vi' },
    })
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.editor).toBe('dsh-tui-no-such-editor-xyz')
      expect(result.error).toMatch(/ENOENT/)
    }
  })

  it('runs the real async spawn path, reads the edited draft back and resumes last', async () => {
    // `sh` writes the file the editor was handed; the argument is the draft path itself.
    const events: string[] = []
    const result = await editInExternalEditor('before', {
      cwd: tempDir(),
      env: { EDITOR: `sh -c 'printf edited > "$0"'` },
      suspend: () => { events.push('suspend') },
      resume: () => { events.push('resume') },
    })
    expect(result).toEqual({ ok: true, text: 'edited', changed: true, editor: 'sh' })
    expect(events).toEqual(['suspend', 'resume'])
  })

  it('awaits an asynchronous run seam and reads its draft back', async () => {
    const events: string[] = []
    const result = await editInExternalEditor('draft', {
      env: { EDITOR: 'vi' },
      suspend: () => { events.push('suspend') },
      resume: () => { events.push('resume') },
      run: async (_command, args) => {
        const file = args[args.length - 1] ?? ''
        await new Promise(resolve => { setTimeout(resolve, 5) })
        writeFileSync(file, 'async edit', 'utf8')
        events.push('run')
        return { status: 0, signal: null }
      },
    })
    expect(result).toEqual({ ok: true, text: 'async edit', changed: true, editor: 'vi' })
    expect(events).toEqual(['suspend', 'run', 'resume'])
  })

  it('keeps the signal guard attached through the child exit tick before detaching it', async () => {
    // `kill -INT 0` from inside an editor exits it at once: the signal can be delivered as
    // the child closes, so the guard must outlive the run by one turn of the event loop.
    const counts = (): { int: number; quit: number } => ({
      int: process.listenerCount('SIGINT'),
      quit: process.listenerCount('SIGQUIT'),
    })
    const baseline = counts()
    let justAfterExit: { int: number; quit: number } | undefined
    const result = await editInExternalEditor('draft', {
      env: { EDITOR: 'vi' },
      run: async (_command, args) => {
        const file = args[args.length - 1] ?? ''
        writeFileSync(file, 'edited', 'utf8')
        // Registered BEFORE the settle tick's own setImmediate, so it fires first in the
        // same check phase: at that point the guard must still be attached.
        setImmediate(() => { justAfterExit = counts() })
        return { status: 0, signal: null }
      },
    })
    expect(result).toEqual({ ok: true, text: 'edited', changed: true, editor: 'vi' })
    expect(justAfterExit).toEqual({ int: baseline.int + 1, quit: baseline.quit + 1 })
    // And it is gone once the editor call has returned.
    expect(counts()).toEqual(baseline)
  })

  it('tracks an open editor and removes its temp draft dir on cleanup (the exit hook path)', async () => {
    expect(isExternalEditorOpen()).toBe(false)
    let file = ''
    let release: (() => void) | undefined
    const pending = editInExternalEditor('draft', {
      env: { EDITOR: 'vi' },
      run: (_command, args): Promise<EditorRunResult> => {
        file = args[args.length - 1] ?? ''
        return new Promise<EditorRunResult>((resolve) => {
          release = () => { resolve({ status: 0, signal: null }) }
        })
      },
    })
    // The edit ran up to the awaited editor call synchronously: the draft dir exists and the
    // TUI can see that an editor owns the terminal.
    await new Promise<void>(resolve => { setImmediate(resolve) })
    const dir = dirname(file)
    expect(existsSync(dir)).toBe(true)
    expect(isExternalEditorOpen()).toBe(true)
    // The one-time `exit` hook that removes stranded draft dirs is installed and idempotent.
    expect(process.listeners('exit')).toContain(cleanupExternalEditorTempDirs)

    // The exit hook deletes the still-open draft directory (a crash or SIGKILL mid-edit),
    // and a second cleanup — the exit hook after a signal cleanup — is harmless.
    cleanupExternalEditorTempDirs()
    expect(existsSync(dir)).toBe(false)
    expect(() => cleanupExternalEditorTempDirs()).not.toThrow()

    release?.()
    const result = await pending
    // The draft vanished under the editor: a clean failure, never a throw.
    expect(result.ok).toBe(false)
    expect(isExternalEditorOpen()).toBe(false)
    expect(existsSync(dir)).toBe(false)
  })

  it('reports no open editor once a normal edit finishes, even when it fails', async () => {
    expect(isExternalEditorOpen()).toBe(false)
    await edited('draft', 'edited')
    expect(isExternalEditorOpen()).toBe(false)
    const failing = fakeEditor(() => {}, { status: 1, signal: null })
    await editInExternalEditor('draft', { env: { EDITOR: 'vi' }, run: failing.run })
    expect(isExternalEditorOpen()).toBe(false)
  })

  it('terminates a live editor child and reports the signal (the TUI SIGTERM/SIGHUP path)', async () => {
    // A PID-only SIGTERM/SIGHUP (a process manager, `kill <pid>`) must not orphan the editor
    // on the tty: the TUI's shutdown path calls terminateExternalEditors() before it deletes
    // the draft directory, so the child is signalled first and the edit settles as killed.
    const dir = tempDir()
    const pidFile = join(dir, 'editor.pid')
    const script = join(dir, 'editor.sh')
    // `exec sleep` keeps the pid the script wrote: the child node spawned IS the sleeper.
    writeFileSync(script, '#!/bin/sh\necho $$ > "$PID_FILE"\nexec sleep 60\n')
    chmodSync(script, 0o755)
    const pending = editInExternalEditor('draft', {
      cwd: dir,
      env: { ...process.env, EDITOR: script, PID_FILE: pidFile },
    })
    const pid = await waitForPid(pidFile)
    // The editor process is genuinely alive while it "owns the terminal".
    expect(() => process.kill(pid, 0)).not.toThrow()
    terminateExternalEditors()
    const result = await pending
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.error).toBe('editor terminated by SIGTERM')
    // Gone (the `close` event fires after the child is reaped), and a second call — the exit
    // hook after a signal cleanup — never signals an unrelated process.
    await waitForGone(pid)
    expect(() => terminateExternalEditors()).not.toThrow()
    expect(isExternalEditorOpen()).toBe(false)
  })

  it('escalates to SIGKILL when an editor traps and ignores SIGTERM/SIGHUP', async () => {
    // A shell-like editor can `trap '' TERM HUP`: the first signal is not enough, and an
    // orphaned editor on the tty would keep the terminal in raw/alternate-screen mode with
    // nobody left to restore it. The escalation kills that child after a short grace.
    const dir = tempDir()
    const pidFile = join(dir, 'editor.pid')
    const script = join(dir, 'stubborn-editor.sh')
    writeFileSync(script, ['#!/bin/sh', "trap '' TERM HUP", 'echo $$ > "$PID_FILE"', 'while :; do sleep 1; done', ''].join('\n'))
    chmodSync(script, 0o755)
    const pending = editInExternalEditor('draft', {
      cwd: dir,
      env: { ...process.env, EDITOR: script, PID_FILE: pidFile },
    })
    const pid = await waitForPid(pidFile)
    expect(() => process.kill(pid, 0)).not.toThrow()
    terminateExternalEditors('SIGTERM', { graceMs: 50 })
    // It ignored SIGTERM, so it only dies once the grace expires and SIGKILL lands.
    await waitForGone(pid)
    const result = await pending
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.error).toBe('editor terminated by SIGKILL')
    expect(isExternalEditorOpen()).toBe(false)
  })

  it('force: true SIGKILLs a stubborn editor immediately (the hard-exit path)', async () => {
    // A second fatal signal exits the process at once: no timer can fire, so the forced path
    // must send SIGKILL synchronously.
    const dir = tempDir()
    const pidFile = join(dir, 'editor.pid')
    const script = join(dir, 'stubborn-editor.sh')
    writeFileSync(script, ['#!/bin/sh', "trap '' TERM HUP", 'echo $$ > "$PID_FILE"', 'while :; do sleep 1; done', ''].join('\n'))
    chmodSync(script, 0o755)
    const pending = editInExternalEditor('draft', {
      cwd: dir,
      env: { ...process.env, EDITOR: script, PID_FILE: pidFile },
    })
    const pid = await waitForPid(pidFile)
    terminateExternalEditors('SIGTERM', { force: true, graceMs: 600_000 })
    const result = await pending
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.error).toBe('editor terminated by SIGKILL')
    await waitForGone(pid)
  })

  it('sweeps a still-terminating editor on a later forced call (no PID reuse)', async () => {
    // A child already signalled stays tracked until it closes: a later forced sweep (the exit
    // hook / second signal) still kills it, and a child that already closed is never signalled.
    const dir = tempDir()
    const pidFile = join(dir, 'editor.pid')
    const script = join(dir, 'stubborn-editor.sh')
    writeFileSync(script, ['#!/bin/sh', "trap '' TERM HUP", 'echo $$ > "$PID_FILE"', 'while :; do sleep 1; done', ''].join('\n'))
    chmodSync(script, 0o755)
    const pending = editInExternalEditor('draft', {
      cwd: dir,
      env: { ...process.env, EDITOR: script, PID_FILE: pidFile },
    })
    const pid = await waitForPid(pidFile)
    // A grace far beyond the test: the timer will never be what kills it.
    terminateExternalEditors('SIGTERM', { graceMs: 600_000 })
    expect(() => process.kill(pid, 0)).not.toThrow()
    terminateExternalEditors('SIGKILL', { force: true })
    await waitForGone(pid)
    const result = await pending
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.error).toBe('editor terminated by SIGKILL')
  })

  it('SIGKILLs a stubborn editor synchronously when the TUI process exits', async () => {
    // A real process exit (the TUI's hard exit, or the exit hook after the shutdown timeout)
    // kills pending timers: only a synchronous sweep in the `exit` listener can still take an
    // editor that ignored SIGTERM down, so it is never orphaned on the tty.
    const dir = tempDir()
    const pidFile = join(dir, 'editor.pid')
    const script = join(dir, 'stubborn-editor.sh')
    writeFileSync(script, ['#!/bin/sh', "trap '' TERM HUP", 'echo $$ > "$PID_FILE"', 'while :; do sleep 1; done', ''].join('\n'))
    chmodSync(script, 0o755)
    const editorModule = pathToFileURL(join(dirname(fileURLToPath(import.meta.url)), '..', 'src', 'core', 'editor.ts')).href
    const tsxLoader = pathToFileURL(createRequire(import.meta.url).resolve('tsx/esm')).href
    const runner = join(dir, 'runner.mjs')
    writeFileSync(runner, [
      `import { readFileSync } from 'node:fs'`,
      `import { editInExternalEditor, terminateExternalEditors } from ${JSON.stringify(editorModule)}`,
      'const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms))',
      `void editInExternalEditor('draft', { cwd: ${JSON.stringify(dir)}, env: { ...process.env, EDITOR: ${JSON.stringify(script)}, PID_FILE: ${JSON.stringify(pidFile)} } })`,
      `for (let i = 0; i < 500; i += 1) { await sleep(10); try { if (readFileSync(${JSON.stringify(pidFile)}, 'utf8').trim().length > 0) break } catch {} }`,
      // A first signal whose grace will never expire, then leave at once: only the
      // synchronous `exit` sweep can still kill the editor.
      `terminateExternalEditors('SIGTERM', { graceMs: 600000 })`,
      'process.exit(0)',
      '',
    ].join('\n'))
    execFileSync(process.execPath, ['--import', tsxLoader, runner], { cwd: dir, timeout: 30_000 })
    const pid = Number.parseInt(readFileSync(pidFile, 'utf8').trim(), 10)
    expect(Number.isSafeInteger(pid) && pid > 0).toBe(true)
    await waitForGone(pid)
  }, 40_000)
})

/** Wait for a pid file written by a spawned editor script to hold a usable pid. */
async function waitForPid(pidFile: string): Promise<number> {
  for (let attempt = 0; attempt < 500; attempt += 1) {
    if (existsSync(pidFile)) {
      const pid = Number.parseInt(readFileSync(pidFile, 'utf8').trim(), 10)
      if (Number.isSafeInteger(pid) && pid > 0) return pid
    }
    await new Promise<void>(resolve => { setTimeout(resolve, 10) })
  }
  throw new Error(`editor pid file was never written: ${pidFile}`)
}

/** Wait until a pid is no longer signalable (the child exited and was reaped). */
async function waitForGone(pid: number): Promise<void> {
  for (let attempt = 0; attempt < 500; attempt += 1) {
    try {
      process.kill(pid, 0)
    } catch {
      return
    }
    await new Promise<void>(resolve => { setTimeout(resolve, 10) })
  }
  throw new Error(`editor child ${pid} was not terminated`)
}
