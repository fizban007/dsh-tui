import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  defaultExportFilename,
  defaultExportsDir,
  exportSessionMarkdown,
  markdownFence,
  writeSessionExport,
} from '../src/core/export.js'
import type { Item } from '../src/core/session.js'
import { flareProfile } from '../src/profiles/flare/index.js'
import { stateWith } from './support/fixtures.js'

const temps: string[] = []
const previousUmask = process.umask(0o022)

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-tui-export-'))
  temps.push(dir)
  return dir
}

afterEach(() => {
  process.umask(previousUmask)
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true })
})

/** The transcript used across the Markdown tests: one of everything worth exporting. */
function transcript(): Item[] {
  return [
    { id: 1, kind: 'banner', profile: 'flare', model: 'local-model', provider: 'flare', cwd: '/tmp', version: '0.0.0' },
    { id: 2, kind: 'user', text: 'fix the bug' },
    { id: 3, kind: 'reasoning', title: 'Thinking', body: 'step one', text: 'step one\nstep two' },
    { id: 4, kind: 'command', text: '/status' },
    { id: 5, kind: 'info', lines: [[{ text: 'info card' }]] },
    { id: 6, kind: 'assistant', text: 'Looking at the file.' },
    { id: 7, kind: 'tool-call', callId: 'c1', name: 'bash', args: '{"command":"ls"}', startedAt: 0 },
    {
      id: 8, kind: 'tool-result', callId: 'c1', name: 'bash', status: 'ok', output: 'a.txt\nb.txt',
      durationMs: 1500, diffs: [{ path: 'src/a.ts', oldText: 'old', newText: 'new' }],
    },
    { id: 9, kind: 'tool-result', callId: 'orphan', name: 'bash', status: 'ok', output: 'orphan output' },
    {
      id: 10, kind: 'shell', command: 'ls -a', cwd: '/tmp', status: 'done', output: '.\n..',
      exitCode: 0, durationMs: 200, startedAt: 0,
    },
    { id: 11, kind: 'notice', text: 'dim-only notice', style: 'dim' },
    { id: 12, kind: 'notice', text: 'careful now', style: 'warn' },
    { id: 13, kind: 'notice', text: 'boom', style: 'err' },
    { id: 14, kind: 'turn-end', outcome: 'completed', durationMs: 3200 },
  ]
}

describe('defaultExportFilename', () => {
  it('stamps UTC and keeps only safe characters', () => {
    const now = new Date(Date.UTC(2024, 0, 2, 3, 4, 5))
    expect(defaultExportFilename(stateWith({ sessionId: 'abcdef12-3456' }), now))
      .toBe('dsh-session-abcdef12-20240102-030405.md')
    // Unsafe characters become underscores and the id is cut to eight characters.
    expect(defaultExportFilename(stateWith({ sessionId: 'we/ird id!!' }), now))
      .toBe('dsh-session-we_ird_i-20240102-030405.md')
    // Nothing usable left: `session` stands in.
    expect(defaultExportFilename(stateWith({ sessionId: '' }), now))
      .toBe('dsh-session-session-20240102-030405.md')
  })
})

describe('markdownFence', () => {
  it('is at least three backticks and outgrows every run inside the text', () => {
    expect(markdownFence('plain text')).toBe('```')
    expect(markdownFence('')).toBe('```')
    expect(markdownFence('has ``` inside')).toBe('````')
    expect(markdownFence('has ```` four')).toBe('`````')
    expect(markdownFence('`a` and ``b``')).toBe('```')
  })
})

describe('exportSessionMarkdown', () => {
  it('renders the header, metadata and every transcript item in order', () => {
    const state = stateWith(transcript(), {
      sessionId: 's1',
      title: 'Bug hunt',
      route: { provider: 'flare', model: 'local-model', reasoningEffort: 'high' },
      cwd: '/repo',
      usage: { inputTokens: 4000, cacheReadTokens: 120000, outputTokens: 1200 },
      contextWindow: 1_000_000,
      sessionUsage: { requests: 8, freshInputTokens: 38000, cacheReadTokens: 602000, outputTokens: 9400 },
      preset: 'work',
    })
    const markdown = exportSessionMarkdown(state, { exportedAt: new Date(Date.UTC(2024, 0, 2, 3, 4, 5)) })
    expect(markdown.startsWith('# Bug hunt\n')).toBe(true)
    expect(markdown.endsWith('\n')).toBe(true)
    expect(markdown.endsWith('\n\n')).toBe(false)
    expect(markdown).toContain('- **Session:** `s1`')
    expect(markdown).toContain('- **Profile:** flare (dsh profile flare)')
    expect(markdown).toContain('- **Model:** local-model · high · flare')
    expect(markdown).toContain('- **Cwd:** `/repo`')
    expect(markdown).toContain('- **Exported:** 2024-01-02T03:04:05.000Z')
    expect(markdown).toContain('- **Preset:** work')
    expect(markdown).toContain('- **Context:** 124,000 / 1,000,000 (12%) · 876,000 remaining')
    expect(markdown).toContain('- **KV cache:** fresh 4,000 · cached 120,000 · hit 97% · session hit 94% across 8 requests')
    expect(markdown).toContain(
      '- **Tokens:** last in 124,000 · out 1,200 · total in 640,000 (602,000 cached, 38,000 fresh) · out 9,400 across 8 requests',
    )
    // User, reasoning and assistant sections.
    expect(markdown).toContain('## User\n\nfix the bug')
    expect(markdown).toContain('<details>\n<summary>Thinking</summary>\n\nstep one\nstep two\n\n</details>')
    expect(markdown).toContain('## Assistant\n\nLooking at the file.')
    // The paired tool call: title, status/duration, JSON args, output, diff.
    expect(markdown).toContain('### Tool: `bash`')
    expect(markdown).toContain('**Status:** ok · 1.5s')
    expect(markdown).toContain('**Arguments:**\n\n```json\n{\n  "command": "ls"\n}\n```')
    expect(markdown).toContain('**Output:**\n\n```text\na.txt\nb.txt\n```')
    expect(markdown).toContain('#### `src/a.ts`')
    expect(markdown).toContain('```diff\n-old\n+new\n```')
    // Local shell card.
    expect(markdown).toContain('### Local shell: `!ls -a`')
    expect(markdown).toContain('**Status:** done · exit 0 · 200ms')
    expect(markdown).toContain('**Cwd:** `/tmp`')
    expect(markdown).toContain('```text\n.\n..\n```')
    // Turn receipt and notices.
    expect(markdown).toContain('---\n\n_completed · 3.2s_')
    expect(markdown).toContain('> **warn:** careful now')
    expect(markdown).toContain('> **err:** boom')
    // Skipped on purpose.
    expect(markdown).not.toContain('dim-only notice')
    expect(markdown).not.toContain('info card')
    expect(markdown).not.toContain('/status')
    expect(markdown).not.toContain('orphan output')
    // Order: user before assistant, tool after the assistant reply, shell after the tool.
    expect(markdown.indexOf('## User')).toBeLessThan(markdown.indexOf('## Assistant'))
    expect(markdown.indexOf('## Assistant')).toBeLessThan(markdown.indexOf('### Tool: `bash`'))
    expect(markdown.indexOf('### Tool: `bash`')).toBeLessThan(markdown.indexOf('### Local shell'))
  })

  it('falls back to the session id heading and omits usage rows when there is none', () => {
    const markdown = exportSessionMarkdown(stateWith([{ id: 1, kind: 'user', text: 'hi' }], { sessionId: 'abcdef123456' }), {
      exportedAt: new Date(Date.UTC(2024, 5, 6, 7, 8, 9)),
    })
    expect(markdown.startsWith('# Session abcdef12\n')).toBe(true)
    expect(markdown).not.toContain('- **Context:**')
    expect(markdown).not.toContain('- **KV cache:**')
    expect(markdown).not.toContain('- **Tokens:**')
    expect(markdown).not.toContain('- **Preset:**')
    expect(markdown).toContain('## User\n\nhi')
  })

  it('outgrows a fenced block inside tool output so the export stays valid Markdown', () => {
    const items: Item[] = [
      { id: 1, kind: 'tool-call', callId: 'c1', name: 'bash', args: 'not json at all', startedAt: 0 },
      { id: 2, kind: 'tool-result', callId: 'c1', name: 'bash', status: 'error', output: '```js\nx()\n```', errorText: 'exit 1' },
    ]
    const markdown = exportSessionMarkdown(stateWith(items))
    expect(markdown).toContain('**Status:** error')
    expect(markdown).toContain('**Error:** exit 1')
    // Non-JSON args are fenced verbatim, not shown as a JSON block.
    expect(markdown).toContain('**Arguments:**\n\n```text\nnot json at all\n```')
    // Output containing a triple-backtick fence is wrapped by a four-backtick fence.
    expect(markdown).toContain('````text\n```js\nx()\n```\n````')
  })

  it('runs the redact callback over the finished Markdown', () => {
    const items: Item[] = [{ id: 1, kind: 'user', text: 'token is hunter2 here' }]
    const markdown = exportSessionMarkdown(stateWith(items), {
      redact: text => text.split('hunter2').join('[redacted]'),
    })
    expect(markdown).toContain('token is [redacted] here')
    expect(markdown).not.toContain('hunter2')
  })

  it('lets a profile add its worker trace and its own /btw card', () => {
    const items: Item[] = [
      { id: 1, kind: 'tool-call', callId: 'w1', name: 'modify', args: '{"task":"rename"}', startedAt: 0 },
      { id: 2, kind: 'tool-result', callId: 'w1', name: 'modify', status: 'ok', output: 'success: true', durationMs: 4200 },
      { id: 3, kind: 'tool-call', callId: 'plain', name: 'read', args: '{"file_path":"a.ts"}', startedAt: 0 },
      { id: 4, kind: 'tool-result', callId: 'plain', name: 'read', status: 'ok', output: 'contents' },
      {
        id: 5, kind: 'btw', btwId: 'btw-1', question: 'why is it slow?', status: 'done',
        steps: [], startedAt: 0, output: 'because of the cache', durationMs: 500,
      },
    ]
    const state = stateWith(items, {
      profileState: {
        workerRecords: {
          w1: {
            version: 1, callId: 'w1', kind: 'modify', task: 'rename', startedAt: 0, durationMs: 4200,
            outcome: 'succeeded', rounds: 2, maxRounds: 16,
            steps: [
              { round: 1, kind: 'tool', tool: 'read', summary: 'a.ts' },
              { round: 2, kind: 'nudge', message: 'keep going' },
            ],
            filesChanged: { created: ['a.ts'], modified: ['b.ts'], deleted: ['c.ts'] },
            conflicts: ['b.ts'],
          },
        },
      },
    })
    const markdown = exportSessionMarkdown(state, { profile: flareProfile })
    expect(markdown).toContain('**Worker trace** (modify · succeeded)')
    expect(markdown).toContain('- Rounds: 2 / 16')
    expect(markdown).toContain('- Duration: 4.2s')
    expect(markdown).toContain('- Changed files: 1 created · 1 modified · 1 deleted')
    expect(markdown).toContain('  - created: `a.ts`')
    expect(markdown).toContain('  - modified: `b.ts`')
    expect(markdown).toContain('  - deleted: `c.ts`')
    expect(markdown).toContain('- Conflicts: `b.ts`')
    expect(markdown).toContain('**Steps:**')
    expect(markdown).toContain('1. (round 1) `read` — a.ts')
    expect(markdown).toContain('2. (round 2) keep going')
    // A tool call without a worker record gets no trace block, and the plain tool keeps its own section.
    expect(markdown.split('**Worker trace**').length - 1).toBe(1)
    expect(markdown).toContain('### Tool: `read`')
    // The profile-owned `/btw` card.
    expect(markdown).toContain('### Side question (`/btw`)')
    expect(markdown).toContain('**Question:** why is it slow?')
    expect(markdown).toContain('**Status:** done · 500ms')
    expect(markdown).toContain('```text\nbecause of the cache\n```')
    // Without the profile neither hook runs.
    const bare = exportSessionMarkdown(state)
    expect(bare).not.toContain('**Worker trace**')
    expect(bare).not.toContain('### Side question')
  })
})

describe('writeSessionExport', () => {
  it('writes a relative path under the cwd with mode 0600 and leaves no temp file behind', () => {
    const cwd = tempDir()
    const markdown = '# Title\n\nbody\n'
    const result = writeSessionExport(markdown, 'notes/out.md', cwd, 'fallback.md')
    expect(result).toEqual({ ok: true, path: join(cwd, 'notes/out.md'), bytes: Buffer.byteLength(markdown, 'utf8') })
    if (!result.ok) return
    expect(readFileSync(result.path, 'utf8')).toBe(markdown)
    expect(statSync(result.path).mode & 0o777).toBe(0o600)
    expect(readdirSync(join(cwd, 'notes')).filter(name => name.startsWith('.dsh-export.'))).toEqual([])
  })

  it('expands a leading ~/ against the env HOME', () => {
    const cwd = tempDir()
    const home = tempDir()
    const result = writeSessionExport('x\n', '~/exported.md', cwd, 'fallback.md', { HOME: home } as NodeJS.ProcessEnv)
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.path).toBe(join(home, 'exported.md'))
    expect(existsSync(result.path)).toBe(true)
  })

  it('falls back to the state exports directory, never the session cwd, when no path is given', () => {
    const cwd = tempDir()
    const state = tempDir()
    const env = { HOME: tempDir(), XDG_STATE_HOME: state } as NodeJS.ProcessEnv
    const result = writeSessionExport('x\n', undefined, cwd, 'dsh-session-s-20240102-030405.md', env)
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.path).toBe(join(state, 'dsh-tui', 'exports', 'dsh-session-s-20240102-030405.md'))
    expect(existsSync(result.path)).toBe(true)
    expect(statSync(result.path).mode & 0o777).toBe(0o600)
    // The transcript is a record, not source: it never lands in the working tree, where a
    // rewind checkpoint or `git status` would see it.
    expect(existsSync(join(cwd, 'dsh-session-s-20240102-030405.md'))).toBe(false)
    // An empty string behaves like no path at all.
    const blank = writeSessionExport('x\n', '   ', cwd, 'fallback.md', env)
    expect(blank.ok).toBe(true)
    if (blank.ok) expect(blank.path).toBe(join(state, 'dsh-tui', 'exports', 'fallback.md'))
  })

  it('resolves defaultExportsDir under XDG_STATE_HOME and ignores an empty or relative one', () => {
    const home = tempDir()
    const state = tempDir()
    expect(defaultExportsDir({ HOME: home, XDG_STATE_HOME: state } as NodeJS.ProcessEnv))
      .toBe(join(state, 'dsh-tui', 'exports'))
    for (const xdg of ['', 'relative/state']) {
      expect(defaultExportsDir({ HOME: home, XDG_STATE_HOME: xdg } as NodeJS.ProcessEnv))
        .toBe(join(home, '.local', 'state', 'dsh-tui', 'exports'))
    }
    expect(defaultExportsDir({ HOME: home } as NodeJS.ProcessEnv))
      .toBe(join(home, '.local', 'state', 'dsh-tui', 'exports'))
  })

  it('creates dsh-tui-owned directories 0700, including the default exports dir', () => {
    const cwd = tempDir()
    const state = tempDir()
    const env = { HOME: tempDir(), XDG_STATE_HOME: state } as NodeJS.ProcessEnv
    const result = writeSessionExport('x\n', undefined, cwd, 'note.md', env)
    expect(result.ok).toBe(true)
    const dir = join(state, 'dsh-tui', 'exports')
    expect(statSync(dir).mode & 0o777).toBe(0o700)
    // A directory this call creates under the cwd is private from the start.
    const nested = writeSessionExport('y\n', 'private/note.md', cwd, 'fallback.md')
    expect(nested.ok).toBe(true)
    expect(statSync(join(cwd, 'private')).mode & 0o777).toBe(0o700)
    // The default exports directory is dsh-tui's own: one left 0755 by an older build is
    // tightened, but an already-existing 0755 state dir above it is left alone.
    const home2 = tempDir()
    const state2 = tempDir()
    const env2 = { HOME: home2, XDG_STATE_HOME: state2 } as NodeJS.ProcessEnv
    const sharedState = join(state2, 'dsh-tui')
    mkdirSync(sharedState, { recursive: true })
    chmodSync(sharedState, 0o755)
    const exportsDir = join(sharedState, 'exports')
    mkdirSync(exportsDir)
    chmodSync(exportsDir, 0o755)
    expect(writeSessionExport('z\n', undefined, cwd, 'note.md', env2).ok).toBe(true)
    expect(statSync(exportsDir).mode & 0o777).toBe(0o700)
    expect(statSync(sharedState).mode & 0o777).toBe(0o755)
  })

  it('leaves the permissions of an existing user-specified parent directory alone', () => {
    const cwd = tempDir()
    const state = tempDir()
    const env = { HOME: tempDir(), XDG_STATE_HOME: state } as NodeJS.ProcessEnv
    // `./` (the session cwd) and `~/public_html`-style siblings are the user's: exporting
    // a transcript into a 0755 directory must never turn it into 0700.
    const loose = join(cwd, 'public_html')
    mkdirSync(loose)
    chmodSync(loose, 0o755)
    const inside = writeSessionExport('z\n', 'public_html/note.md', cwd, 'fallback.md', env)
    expect(inside.ok).toBe(true)
    expect(statSync(loose).mode & 0o777).toBe(0o755)
    // Exporting straight into the working directory keeps it as it is too.
    chmodSync(cwd, 0o755)
    expect(writeSessionExport('w\n', 'notes.md', cwd, 'fallback.md', env).ok).toBe(true)
    expect(statSync(cwd).mode & 0o777).toBe(0o755)
    // Only a directory this call creates under the user's parent is tightened.
    const fresh = writeSessionExport('v\n', 'public_html/sub/note.md', cwd, 'fallback.md', env)
    expect(fresh.ok).toBe(true)
    expect(statSync(join(loose, 'sub')).mode & 0o777).toBe(0o700)
    expect(statSync(loose).mode & 0o777).toBe(0o755)
  })

  it('keeps an absolute path as given and overwrites an existing file', () => {
    const dir = tempDir()
    const target = join(dir, 'absolute.md')
    writeFileSync(target, 'old content', 'utf8')
    const result = writeSessionExport('new content\n', target, dir, 'fallback.md')
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.path).toBe(target)
    expect(readFileSync(target, 'utf8')).toBe('new content\n')
    expect(statSync(target).mode & 0o777).toBe(0o600)
  })

  it('returns ok false instead of throwing when the target cannot be written', () => {
    const cwd = tempDir()
    // A regular file where a directory would have to be: mkdir fails with ENOTDIR.
    writeFileSync(join(cwd, 'blocked'), 'not a directory', 'utf8')
    const result = writeSessionExport('x\n', join('blocked', 'nested', 'out.md'), cwd, 'fallback.md')
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(typeof result.error).toBe('string')
    expect(result.error.length).toBeGreaterThan(0)
    expect(existsSync(join(cwd, 'fallback.md'))).toBe(false)
  })

  it('refuses a directory destination cleanly instead of a raw EISDIR with a temp path', () => {
    const cwd = tempDir()
    const dir = join(cwd, 'folder')
    mkdirSync(dir)
    // An existing directory (absolute, relative or file-looking) is refused up front.
    for (const raw of [dir, 'folder', 'folder/', join('folder', '.')]) {
      const result = writeSessionExport('x\n', raw, cwd, 'fallback.md')
      expect(result.ok, `raw=${raw}`).toBe(false)
      if (result.ok) continue
      expect(result.error, `raw=${raw}`).toBe(`Cannot export to directory: ${resolve(dir)}`)
      // No raw fs errno and no leaked temp-file name in the message.
      expect(result.error).not.toMatch(/EISDIR|ENOTDIR|EACCES|\.dsh-export\./)
    }
    // An existing directory whose name looks like a file is a directory all the same.
    const fileNamedDir = join(cwd, 'notes.md')
    mkdirSync(fileNamedDir)
    const named = writeSessionExport('x\n', 'notes.md', cwd, 'fallback.md')
    expect(named).toEqual({ ok: false, error: `Cannot export to directory: ${resolve(fileNamedDir)}` })
    // A trailing separator names a directory even before it exists: refused without
    // creating anything and without writing a temp file beside it.
    const fresh = writeSessionExport('x\n', 'fresh/', cwd, 'fallback.md')
    expect(fresh).toEqual({ ok: false, error: `Cannot export to directory: ${resolve(join(cwd, 'fresh'))}` })
    expect(existsSync(join(cwd, 'fresh'))).toBe(false)
    // `~/` and `~` both name the home directory.
    const home = tempDir()
    const env = { HOME: home } as NodeJS.ProcessEnv
    for (const raw of ['~/', '~', '~//', '~\\']) {
      const result = writeSessionExport('x\n', raw, cwd, 'fallback.md', env)
      expect(result, `raw=${raw}`).toEqual({ ok: false, error: `Cannot export to directory: ${resolve(home)}` })
    }
    // Nothing was written or left behind anywhere the refusal touched.
    expect(readdirSync(cwd).sort()).toEqual(['folder', 'notes.md'])
    expect(readdirSync(dir)).toEqual([])
    expect(readdirSync(home)).toEqual([])
    // A file path in the same tree still exports as usual.
    expect(writeSessionExport('ok\n', 'folder/note.md', cwd, 'fallback.md').ok).toBe(true)
  })

  it('refuses trailing . and .. segments before resolve can turn out/. into a file named out', () => {
    const cwd = tempDir()
    const home = tempDir()
    const env = { HOME: home } as NodeJS.ProcessEnv
    // `out/.` names the directory `out`; resolving first would drop the `.` and leave a
    // regular file called `out` in the cwd. The same holds for a missing nested parent, for
    // `..`, and for `~/..`, so the raw path is refused before `resolve` collapses it.
    const hereAndParent: Array<{ raw: string; expected: string }> = [
      { raw: 'out/.', expected: join(cwd, 'out') },
      // `out/..` names the parent of the (missing) `out` directory, which is the cwd itself.
      { raw: 'out/..', expected: cwd },
      { raw: 'a/b/.', expected: join(cwd, 'a', 'b') },
      { raw: '.', expected: cwd },
      { raw: '..', expected: resolve(cwd, '..') },
      { raw: 'out/./', expected: join(cwd, 'out') },
      { raw: 'a/b/../', expected: join(cwd, 'a') },
    ]
    for (const { raw, expected } of hereAndParent) {
      const result = writeSessionExport('x\n', raw, cwd, 'fallback.md', env)
      expect(result, `raw=${raw}`).toEqual({ ok: false, error: `Cannot export to directory: ${expected}` })
      if (result.ok) continue
      expect(result.error, `raw=${raw}`).not.toMatch(/EISDIR|ENOTDIR|EACCES|\.dsh-export\./)
    }
    const homeSegments: Array<{ raw: string; expected: string }> = [
      { raw: '~/.', expected: home },
      { raw: '~/..', expected: resolve(home, '..') },
      { raw: '~/nested/.', expected: join(home, 'nested') },
    ]
    for (const { raw, expected } of homeSegments) {
      const result = writeSessionExport('x\n', raw, cwd, 'fallback.md', env)
      expect(result, `raw=${raw}`).toEqual({ ok: false, error: `Cannot export to directory: ${expected}` })
    }
    // Nothing was created anywhere: not `out`, not `a`, not `~/.` and no temp file.
    expect(readdirSync(cwd)).toEqual([])
    expect(readdirSync(home)).toEqual([])
    // A dot-prefixed *file* name is still an ordinary export target: only a bare `.`/`..`
    // segment is a directory.
    expect(writeSessionExport('y\n', '.hidden.md', cwd, 'fallback.md').ok).toBe(true)
    expect(readFileSync(join(cwd, '.hidden.md'), 'utf8')).toBe('y\n')
    // A trailing plain name still exports, even with a dot inside it.
    const dotted = writeSessionExport('z\n', 'notes/..draft.md', cwd, 'fallback.md')
    expect(dotted.ok).toBe(true)
    expect(readdirSync(cwd).sort()).toEqual(['.hidden.md', 'notes'])
  })
})
