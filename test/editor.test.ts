import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  editInExternalEditor,
  resolveEditor,
  splitCommandLine,
  type EditInEditorOptions,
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
function edited(initial: string, written: string, env: NodeJS.ProcessEnv = { EDITOR: 'vi' }): ReturnType<typeof editInExternalEditor> {
  const fake = fakeEditor(file => { writeFileSync(file, written, 'utf8') })
  return editInExternalEditor(initial, { env, run: fake.run })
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
  it('writes a private 0600 draft, runs the parsed editor on it, and returns the edit', () => {
    const cwd = tempDir()
    const env: NodeJS.ProcessEnv = { EDITOR: 'code --wait' }
    const fake = fakeEditor(file => { writeFileSync(file, 'hello world\n', 'utf8') })
    const result = editInExternalEditor('hello', { cwd, env, run: fake.run })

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

  it('suspends before running, cleans up, reads back, and resumes last', () => {
    const events: string[] = []
    let file = ''
    const fake = fakeEditor(
      path => { writeFileSync(path, 'edited', 'utf8') },
      { status: 0, signal: null },
      path => { file = path; events.push(`run:${existsSync(path)}`) },
    )
    const result = editInExternalEditor('draft', {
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

  it('reports an unchanged draft when the editor saved the same text', () => {
    expect(edited('hello', 'hello')).toEqual({ ok: true, text: 'hello', changed: false, editor: 'vi' })
    // A CRLF rewrite is not an edit: line endings are normalized before comparing.
    expect(edited('a\nb', 'a\r\nb\r\n')).toEqual({ ok: true, text: 'a\nb', changed: false, editor: 'vi' })
  })

  it('drops the single newline an editor appends on save, keeping intentional ones', () => {
    // Empty draft: vim saving `hello\n` leaves `hello`, not a stray empty line.
    expect(edited('', 'hello\n')).toEqual({ ok: true, text: 'hello', changed: true, editor: 'vi' })
    // Only one newline is dropped: a deliberately added blank line survives.
    expect(edited('', 'hello\n\n')).toEqual({ ok: true, text: 'hello\n', changed: true, editor: 'vi' })
    expect(edited('hello', 'hello\n')).toEqual({ ok: true, text: 'hello', changed: false, editor: 'vi' })
    expect(edited('hello', 'hello\n\n')).toEqual({ ok: true, text: 'hello\n', changed: true, editor: 'vi' })
    // A draft that already ended in a newline is left alone entirely.
    expect(edited('hello\n', 'hello\n')).toEqual({ ok: true, text: 'hello\n', changed: false, editor: 'vi' })
    expect(edited('hello\n', 'hello\n\n')).toEqual({ ok: true, text: 'hello\n\n', changed: true, editor: 'vi' })
    // No trailing newline at all: nothing to drop.
    expect(edited('hi', 'bye')).toEqual({ ok: true, text: 'bye', changed: true, editor: 'vi' })
    expect(edited('', 'one\ntwo\n')).toEqual({ ok: true, text: 'one\ntwo', changed: true, editor: 'vi' })
  })

  it('labels the editor by its basename and passes the parsed command line through', () => {
    const fake = fakeEditor(
      file => { writeFileSync(file, 'x', 'utf8') },
      { status: 1, signal: null },
    )
    const result = editInExternalEditor('draft', { env: { EDITOR: '/opt/tools/my-editor --flag' }, run: fake.run })
    expect(fake.calls[0]?.command).toBe('/opt/tools/my-editor')
    expect(fake.calls[0]?.args.slice(0, -1)).toEqual(['--flag'])
    expect(result).toEqual({ ok: false, error: 'editor exited with status 1', editor: 'my-editor' })
  })

  it('reports a non-zero exit, a signal and a spawn error without throwing', () => {
    const exitTwo = fakeEditor(() => {}, { status: 2, signal: null })
    expect(editInExternalEditor('draft', { env: { EDITOR: 'code' }, run: exitTwo.run }))
      .toEqual({ ok: false, error: 'editor exited with status 2', editor: 'code' })

    const killed = fakeEditor(() => {}, { status: null, signal: 'SIGTERM' })
    expect(editInExternalEditor('draft', { env: { EDITOR: 'vi' }, run: killed.run }))
      .toEqual({ ok: false, error: 'editor terminated by SIGTERM', editor: 'vi' })

    const noStatus = fakeEditor(() => {}, { status: null, signal: null })
    expect(editInExternalEditor('draft', { env: { EDITOR: 'vi' }, run: noStatus.run }))
      .toEqual({ ok: false, error: 'editor did not exit cleanly', editor: 'vi' })

    const spawnFailed = fakeEditor(() => {}, {
      status: null,
      signal: null,
      error: new Error('spawnSync code ENOENT'),
    })
    expect(editInExternalEditor('draft', { env: { EDITOR: 'code' }, run: spawnFailed.run }))
      .toEqual({ ok: false, error: 'spawnSync code ENOENT', editor: 'code' })
  })

  it('resumes and removes the temp dir after a failed editor run', () => {
    const events: string[] = []
    let file = ''
    const fake = fakeEditor(
      () => {},
      { status: 1, signal: null },
      path => { file = path },
    )
    const result = editInExternalEditor('draft', {
      env: { EDITOR: 'vi' },
      suspend: () => { events.push('suspend') },
      resume: () => { events.push(`resume:${existsSync(file)}`) },
      run: fake.run,
    })
    expect(result.ok).toBe(false)
    expect(events).toEqual(['suspend', 'resume:false'])
  })

  it('fails cleanly when the editor deletes the draft or resume throws', () => {
    const gone = fakeEditor(file => { unlinkSync(file) })
    const missing = editInExternalEditor('draft', { env: { EDITOR: 'vi' }, run: gone.run })
    expect(missing.ok).toBe(false)
    if (!missing.ok) {
      expect(missing.editor).toBe('vi')
      expect(missing.error).toMatch(/ENOENT/)
    }
    // Even with a broken resume hook the edited draft still comes back.
    const fake = fakeEditor(file => { writeFileSync(file, 'kept', 'utf8') })
    const kept = editInExternalEditor('draft', {
      env: { EDITOR: 'vi' },
      resume: () => { throw new Error('terminal restore failed') },
      run: fake.run,
    })
    expect(kept).toEqual({ ok: true, text: 'kept', changed: true, editor: 'vi' })
  })

  it('does not run or resume when suspend itself throws', () => {
    const fake = fakeEditor(() => {})
    let resumed = 0
    const result = editInExternalEditor('draft', {
      env: { EDITOR: 'vi' },
      suspend: () => { throw new Error('no tty') },
      resume: () => { resumed += 1 },
      run: fake.run,
    })
    expect(result).toEqual({ ok: false, error: 'no tty', editor: 'vi' })
    expect(fake.calls).toHaveLength(0)
    expect(resumed).toBe(0)
  })

  it('swallows SIGINT/SIGQUIT while the editor runs, even when it fails, and detaches them afterwards', () => {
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
      const result = editInExternalEditor('draft', { env: { EDITOR: 'vi' }, run: fake.run })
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
    const result = editInExternalEditor('draft', {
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

  it('resolves $VISUAL first when no run seam is injected', () => {
    // A missing binary exercises the real spawn path: no throw, a clean failure report.
    const result = editInExternalEditor('draft', {
      cwd: tempDir(),
      env: { VISUAL: 'dsh-tui-no-such-editor-xyz', EDITOR: 'vi' },
    })
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.editor).toBe('dsh-tui-no-such-editor-xyz')
      expect(result.error).toMatch(/ENOENT/)
    }
  })
})
