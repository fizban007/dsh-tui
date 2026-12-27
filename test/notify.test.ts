import { mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough, Writable } from 'node:stream'
import React from 'react'
import { render } from 'ink'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  DEFAULT_NOTIFY_MODE, NOTIFY_MODES, NotificationTracker, emitTerminalNotification,
  formatTerminalNotification, isNotifyMode, notificationTitleForCwd, parseNotifyMode, resolveNotifyProtocol,
  type NotificationSnapshot, type NotifyMode,
} from '../src/core/notify.js'
import {
  loadNotifyConfig, loadNotifyMode, saveNotifyMode, updateConfigTomlNotify,
} from '../src/state/config.js'
import { loadPreferences, savePreferences, updatePreferences } from '../src/state/preferences.js'
import { loadThemeConfig } from '../src/ui/custom-themes.js'
import { configPath, loadConfigDefault } from '../src/config.js'
import { resolveStartupPreferences } from '../src/tui.js'
import { App } from '../src/ui/App.js'
import { SessionController } from '../src/ui/controller.js'
import * as checkpointState from '../src/state/checkpoints.js'
import { FLARE_BRIDGE_METHODS, makeFakeConnection } from './support/fixtures.js'

/** A non-TTY Ink destination capturing every frame. */
class Capture extends Writable {
  isTTY = false
  columns = 100
  rows = 30
  private readonly chunks: string[] = []
  override _write(chunk: unknown, _encoding: BufferEncoding, callback: (error?: Error | null) => void): void {
    this.chunks.push(String(chunk))
    callback()
  }
  text(): string {
    return this.chunks.join('')
  }
  frames(): string[] {
    return this.chunks.filter(chunk => chunk.trim().length > 0)
  }
  lastFrame(): string {
    return this.frames().at(-1) ?? ''
  }
}

function fakeStdin(): PassThrough {
  const stdin = new PassThrough() as PassThrough & { isTTY?: boolean; setRawMode?: (mode: boolean) => unknown; ref?: () => unknown; unref?: () => unknown }
  stdin.isTTY = true
  stdin.setRawMode = () => stdin
  stdin.ref = () => stdin
  stdin.unref = () => stdin
  return stdin
}

const tick = (): Promise<void> => new Promise(resolve => { setTimeout(resolve, 20) })
const escSettle = (): Promise<void> => new Promise(resolve => { setTimeout(resolve, 70) })

const cleanEnv = (extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv => ({ ...extra })

describe('resolveNotifyProtocol', () => {
  it('honours explicit modes over terminal detection', () => {
    const iTerm = cleanEnv({ TERM_PROGRAM: 'iTerm.app' })
    const ghostty = cleanEnv({ TERM_PROGRAM: 'ghostty', GHOSTTY_RESOURCES_DIR: '/opt/ghostty' })
    expect(resolveNotifyProtocol('off', iTerm)).toBe('off')
    expect(resolveNotifyProtocol('bel', ghostty)).toBe('bel')
    expect(resolveNotifyProtocol('osc9', ghostty)).toBe('osc9')
    expect(resolveNotifyProtocol('osc777', iTerm)).toBe('osc777')
  })

  it('prefers OSC 777 on Ghostty, kitty, VTE and rxvt-unicode', () => {
    expect(resolveNotifyProtocol('auto', { GHOSTTY_RESOURCES_DIR: '/opt/ghostty' })).toBe('osc777')
    expect(resolveNotifyProtocol('auto', { TERM_PROGRAM: 'ghostty' })).toBe('osc777')
    expect(resolveNotifyProtocol('auto', { KITTY_WINDOW_ID: '3' })).toBe('osc777')
    expect(resolveNotifyProtocol('auto', { TERM: 'xterm-kitty' })).toBe('osc777')
    expect(resolveNotifyProtocol('auto', { VTE_VERSION: '7600' })).toBe('osc777')
    expect(resolveNotifyProtocol('auto', { RXVT_UNICODE: '1' })).toBe('osc777')
    expect(resolveNotifyProtocol('auto', { TERM: 'rxvt-unicode-256color' })).toBe('osc777')
  })

  it('prefers OSC 9 on iTerm2, WezTerm, Windows Terminal and ConEmu', () => {
    expect(resolveNotifyProtocol('auto', { TERM_PROGRAM: 'iTerm.app' })).toBe('osc9')
    expect(resolveNotifyProtocol('auto', { TERM_PROGRAM: 'WezTerm' })).toBe('osc9')
    expect(resolveNotifyProtocol('auto', { WEZTERM_EXECUTABLE: '/usr/bin/wezterm' })).toBe('osc9')
    expect(resolveNotifyProtocol('auto', { WT_SESSION: 'abc-123' })).toBe('osc9')
    expect(resolveNotifyProtocol('auto', { ConEmuPID: '4242' })).toBe('osc9')
  })

  it('uses BEL inside tmux/screen and on unknown terminals, but explicit OSC modes still pass through', () => {
    expect(resolveNotifyProtocol('auto', { TMUX: '/tmp/tmux-1000/default,1,0', TERM_PROGRAM: 'iTerm.app' })).toBe('bel')
    expect(resolveNotifyProtocol('auto', { STY: '1234.pts-0.host', TERM_PROGRAM: 'ghostty' })).toBe('bel')
    expect(resolveNotifyProtocol('auto', { TERM: 'screen-256color', KITTY_WINDOW_ID: '1' })).toBe('bel')
    expect(resolveNotifyProtocol('auto', { TERM: 'tmux-256color' })).toBe('bel')
    // Explicit choices still emit what the user pinned.
    expect(resolveNotifyProtocol('osc9', { TMUX: '1', TERM_PROGRAM: 'iTerm.app' })).toBe('osc9')
    expect(resolveNotifyProtocol('osc777', { STY: '1', TERM_PROGRAM: 'ghostty' })).toBe('osc777')
    expect(resolveNotifyProtocol('auto', {})).toBe('bel')
    expect(resolveNotifyProtocol('auto', { TERM: 'xterm-256color' })).toBe('bel')
  })

  it('strictly parses modes and falls back to auto', () => {
    for (const mode of NOTIFY_MODES) {
      expect(isNotifyMode(mode)).toBe(true)
      expect(parseNotifyMode(mode)).toBe(mode)
    }
    expect(DEFAULT_NOTIFY_MODE).toBe('auto')
    for (const invalid of ['', 'auto ', 'AUTO', 'off ', 'bell', 'osc-9', 0, null, undefined, {}, ['bel']]) {
      expect(isNotifyMode(invalid)).toBe(false)
      expect(parseNotifyMode(invalid)).toBe('auto')
    }
  })
})

describe('formatTerminalNotification', () => {
  it('formats BEL, OSC 9 and OSC 777 payloads', () => {
    expect(formatTerminalNotification('bel', { title: 'ignored', body: 'ignored' })).toBe('\x07')
    expect(formatTerminalNotification('off', { title: 'ignored', body: 'ignored' })).toBe('')
    expect(formatTerminalNotification('osc9', { title: 'dsh-tui', body: 'Turn complete' }))
      .toBe('\x1b]9;dsh-tui: Turn complete\x07')
    expect(formatTerminalNotification('osc9', { title: '', body: 'Input needed' })).toBe('\x1b]9;Input needed\x07')
    expect(formatTerminalNotification('osc777', { title: 'dsh-tui (proj)', body: 'Turn complete' }))
      .toBe('\x1b]777;notify;dsh-tui (proj);Turn complete\x07')
  })

  it('strips all controls, escapes, ST and OSC/CSI injection attempts', () => {
    const hostile = [
      'start',
      '\x1b]777;notify;evil;injected\x07',
      '\x1b[31mred\x1b[0m',
      '\x1b\\',
      '\x00\x01\x07\x0a\x0d\x7f\x80\x85\x9c\x9f',
      'end',
    ].join(' ')
    const seq = formatTerminalNotification('osc777', { title: hostile, body: hostile })
    expect(seq.startsWith('\x1b]777;notify;')).toBe(true)
    expect(seq.endsWith('\x07')).toBe(true)
    // Exactly one ESC (the OSC introducer) and one BEL (the terminator).
    expect(seq.match(/\x1b/g)).toHaveLength(1)
    expect(seq.match(/\x07/g)).toHaveLength(1)
    const inner = seq.slice('\x1b]777;notify;'.length, -1)
    expect(inner).not.toMatch(/[\u0000-\u001f\u007f-\u009f]/)
    // No raw escape payloads survive: the injected OSC is removed entirely.
    expect(inner).not.toContain('evil')
    expect(inner).not.toContain('injected')
    const match = /^([^;]*);([\s\S]*)$/.exec(inner)
    expect(match).not.toBeNull()
    expect(match![1]).not.toContain(';')
    expect(seq).not.toContain('\x1b\\')
  })

  it('replaces semicolons in the OSC 777 title while keeping them out of the separator', () => {
    const seq = formatTerminalNotification('osc777', { title: 'dsh-tui;notify;evil', body: 'body;with;semis' })
    expect(seq).toBe('\x1b]777;notify;dsh-tui notify evil;body;with;semis\x07')
    const inner = seq.slice('\x1b]777;notify;'.length, -1)
    const sep = inner.indexOf(';')
    const title = sep === -1 ? inner : inner.slice(0, sep)
    const body = sep === -1 ? '' : inner.slice(sep + 1)
    expect(title).toBe('dsh-tui notify evil')
    expect(body).toBe('body;with;semis')
  })

  it('normalizes whitespace and caps title and body lengths', () => {
    expect(formatTerminalNotification('osc9', { title: '  a \n\t  b  ', body: ' c\r\nd ' }))
      .toBe('\x1b]9;a b: c d\x07')
    const longTitle = 'T'.repeat(200)
    const longBody = 'B'.repeat(500)
    const osc777 = formatTerminalNotification('osc777', { title: longTitle, body: longBody })
    const inner = osc777.slice('\x1b]777;notify;'.length, -1)
    const sep = inner.indexOf(';')
    expect(inner.slice(0, sep)).toHaveLength(64)
    expect(inner.slice(sep + 1)).toHaveLength(160)
    const osc9 = formatTerminalNotification('osc9', { title: longTitle, body: longBody })
    const osc9Text = osc9.slice('\x1b]9;'.length, -1)
    expect(osc9Text).toBe(`${'T'.repeat(64)}: ${'B'.repeat(160)}`)
  })

  it('sanitizes OSC 9 injection too and never leaves a raw BEL inside the payload', () => {
    const seq = formatTerminalNotification('osc9', { title: 't\x1b]9;evil\x07', body: 'b\x07\x1b]0;title\x07' })
    expect(seq.startsWith('\x1b]9;')).toBe(true)
    expect(seq.endsWith('\x07')).toBe(true)
    expect(seq.match(/\x1b/g)).toHaveLength(1)
    expect(seq.match(/\x07/g)).toHaveLength(1)
    expect(seq).not.toContain('evil')
  })

  it('does not split a surrogate pair at the length cap', () => {
    const title = '😀'.repeat(40)
    const seq = formatTerminalNotification('osc777', { title, body: 'ok' })
    const inner = seq.slice('\x1b]777;notify;'.length, -1)
    const outTitle = inner.slice(0, inner.indexOf(';'))
    expect(outTitle.length).toBeLessThanOrEqual(64)
    expect(outTitle).not.toMatch(/[\uD800-\uDBFF]$/)
    expect(outTitle).not.toContain('\uFFFD')
  })

  it('builds a concise safe title from the cwd basename', () => {
    expect(notificationTitleForCwd('/tmp/project')).toBe('dsh-tui (project)')
    expect(notificationTitleForCwd('/tmp/project/')).toBe('dsh-tui (project)')
    expect(notificationTitleForCwd('')).toBe('dsh-tui')
    expect(notificationTitleForCwd('/')).toBe('dsh-tui')
    expect(notificationTitleForCwd('/tmp/bad\x1b]title;name')).toMatch(/^dsh-tui \(/)
    expect(notificationTitleForCwd('/tmp/bad\x1b]title;name')).not.toMatch(/[\u0000-\u001f\u007f-\u009f]/)
  })
})

describe('emitTerminalNotification', () => {
  it('writes the resolved protocol sequence when enabled on a TTY', () => {
    const writes: string[] = []
    const write = (sequence: string): void => { writes.push(sequence) }
    expect(emitTerminalNotification('auto', { title: 'dsh-tui', body: 'Turn complete' }, {
      env: { TERM_PROGRAM: 'iTerm.app' }, isTTY: true, write,
    })).toBe(true)
    expect(emitTerminalNotification('auto', { title: 'dsh-tui', body: 'Turn complete' }, {
      env: { TERM_PROGRAM: 'ghostty' }, isTTY: true, write,
    })).toBe(true)
    expect(emitTerminalNotification('auto', { title: 'dsh-tui', body: 'Turn complete' }, {
      env: {}, isTTY: true, write,
    })).toBe(true)
    expect(writes).toEqual([
      '\x1b]9;dsh-tui: Turn complete\x07',
      '\x1b]777;notify;dsh-tui;Turn complete\x07',
      '\x07',
    ])
  })

  it('suppresses on off, non-TTY and writes a delta only for explicit modes', () => {
    const writes: string[] = []
    const write = (sequence: string): void => { writes.push(sequence) }
    expect(emitTerminalNotification('off', { title: 't', body: 'b' }, { env: { TERM_PROGRAM: 'ghostty' }, isTTY: true, write })).toBe(false)
    expect(emitTerminalNotification('auto', { title: 't', body: 'b' }, { env: { TERM_PROGRAM: 'ghostty' }, isTTY: false, write })).toBe(false)
    expect(emitTerminalNotification('osc9', { title: 'hello', body: 'world' }, { env: { TERM_PROGRAM: 'ghostty' }, isTTY: true, write })).toBe(true)
    expect(writes).toEqual(['\x1b]9;hello: world\x07'])
  })

  it('swallows a write failure on a closed terminal', () => {
    expect(emitTerminalNotification('bel', { title: 't', body: 'b' }, {
      env: {}, isTTY: true, write: () => { throw new Error('EPIPE') },
    })).toBe(false)
  })
})

describe('NotificationTracker state machine', () => {
  const snapshot = (extra: Partial<NotificationSnapshot> = {}): NotificationSnapshot => ({
    sessionId: 's1', cwd: '/tmp/project', status: 'idle', inFlight: false, switching: false, items: [], ...extra,
  })

  it('fires once per approval id even across re-renders and never leaks the reason or action', () => {
    const tracker = new NotificationTracker()
    // Baseline snapshot with an approval already on screen never notifies.
    const approval = { id: 'approval-1', toolName: 'bash', reason: 'cat .env SECRET=raw' }
    expect(tracker.observe(snapshot({ status: 'running', inFlight: true, pendingApproval: approval }))).toEqual([])
    expect(tracker.observe(snapshot({ status: 'running', inFlight: true, pendingApproval: approval, items: [{ kind: 'user' }] }))).toEqual([])
    const second = { id: 'approval-2', toolName: 'bash', reason: 'rm -rf /secret' }
    const drafts = tracker.observe(snapshot({ status: 'running', inFlight: true, pendingApproval: second }))
    expect(drafts).toEqual([{
      kind: 'approval', title: 'dsh-tui (project)', body: 'Approval needed: bash',
    }])
    // Same id again under another snapshot: deduplicated.
    expect(tracker.observe(snapshot({ status: 'running', inFlight: true, pendingApproval: second }))).toEqual([])
    // A fresh id fires again, with a sanitized short label.
    const third = { id: 'approval-3', toolName: 'bash\x1b[31m;tool', reason: 'SECRET' }
    const again = tracker.observe(snapshot({ status: 'running', inFlight: true, pendingApproval: third }))
    expect(again).toHaveLength(1)
    expect(again[0]?.body).toContain('Approval needed:')
    expect(again[0]?.body).not.toContain('\x1b')
    expect(again[0]?.body).not.toContain('SECRET')
  })

  it('fires once per question id/requestId with the Input needed body', () => {
    const tracker = new NotificationTracker()
    expect(tracker.observe(snapshot())).toEqual([])
    const q1 = { id: 'question-1', requestId: 'r1', questions: [{ question: 'Continue?' }] }
    expect(tracker.observe(snapshot({ pendingQuestion: q1 }))).toHaveLength(1)
    expect(tracker.observe(snapshot({ pendingQuestion: q1, items: [{ kind: 'user' }] }))).toEqual([])
    // Same requestId, new object: still one notification.
    const q1b = { id: 'question-1', requestId: 'r1', questions: [{ question: 'Continue?' }] }
    expect(tracker.observe(snapshot({ pendingQuestion: q1b }))).toEqual([])
    const q2 = { requestId: 'r2', questions: [{ question: 'Pick one' }] }
    expect(tracker.observe(snapshot({ pendingQuestion: q2 }))).toEqual([
      { kind: 'question', title: 'dsh-tui (project)', body: 'Input needed' },
    ])
    // The same requestId in another object dedupes by requestId.
    expect(tracker.observe(snapshot({ pendingQuestion: { requestId: 'r2', questions: [{ question: 'Different?' }] } }))).toEqual([])
  })

  it('notifies on a live completed or failed turn, but never on abort, cancel or stopping', () => {
    const completed = new NotificationTracker()
    completed.observe(snapshot({ status: 'running', inFlight: true, items: [{ kind: 'user' }] }))
    expect(completed.observe(snapshot({
      status: 'idle', inFlight: false,
      items: [{ kind: 'user' }, { kind: 'turn-end', outcome: 'completed' }],
      programOutcome: { state: 'done' },
    }))).toEqual([{ kind: 'turn-complete', title: 'dsh-tui (project)', body: 'Turn complete' }])

    const failed = new NotificationTracker()
    failed.observe(snapshot({ status: 'running', inFlight: true }))
    expect(failed.observe(snapshot({
      status: 'idle', inFlight: false,
      items: [{ kind: 'turn-end', outcome: 'error' }],
      programOutcome: { state: 'error', msg: 'boom' },
    }))).toEqual([{ kind: 'turn-failed', title: 'dsh-tui (project)', body: 'Turn failed' }])

    for (const outcome of ['interrupted', 'aborted', 'cancelled', 'forked']) {
      const aborted = new NotificationTracker()
      aborted.observe(snapshot({ status: 'running', inFlight: true }))
      expect(aborted.observe(snapshot({
        status: 'idle', inFlight: false,
        items: [{ kind: 'turn-end', outcome }],
        programOutcome: { state: 'idle' },
      })), outcome).toEqual([])
    }

    const stopping = new NotificationTracker()
    stopping.observe(snapshot({ status: 'running', inFlight: true }))
    stopping.observe(snapshot({ status: 'running', inFlight: true, stopping: true }))
    expect(stopping.observe(snapshot({
      status: 'idle', inFlight: false, items: [{ kind: 'turn-end', outcome: 'completed' }], programOutcome: { state: 'done' },
    }))).toEqual([])

    const cancelled = new NotificationTracker()
    cancelled.observe(snapshot({ status: 'running', inFlight: true }))
    cancelled.cancelTurn()
    expect(cancelled.observe(snapshot({
      status: 'idle', inFlight: false, items: [{ kind: 'turn-end', outcome: 'completed' }], programOutcome: { state: 'done' },
    }))).toEqual([])

    // A turn that fails via programOutcome/send-failure (no turn/end item) still notifies.
    const sendFailed = new NotificationTracker()
    sendFailed.observe(snapshot({ status: 'running', inFlight: true }))
    expect(sendFailed.observe(snapshot({
      status: 'idle', inFlight: false, programOutcome: { state: 'error', msg: 'send failed' },
    }))).toEqual([{ kind: 'turn-failed', title: 'dsh-tui (project)', body: 'Turn failed' }])
  })

  it('suppresses initial connect, switching/replay and session changes', () => {
    // Initial snapshot already idle with replayed turn/end history: silence.
    const replay = new NotificationTracker()
    const replayItems = [{ kind: 'user' }, { kind: 'turn-end', outcome: 'completed' }]
    expect(replay.observe(snapshot({ status: 'idle', items: replayItems }))).toEqual([])
    expect(replay.observe(snapshot({ status: 'idle', items: replayItems }))).toEqual([])

    // Connecting snapshot: even busy/idle transitions are silent.
    const connecting = new NotificationTracker()
    connecting.observe(snapshot({ status: 'idle', connecting: true }))
    connecting.observe(snapshot({ status: 'running', inFlight: true, connecting: true }))
    expect(connecting.observe(snapshot({
      status: 'idle', connecting: true, items: [{ kind: 'turn-end', outcome: 'completed' }],
    }))).toEqual([])

    // Resume/replay switch lock: busy -> idle while switching is silent, including pending requests.
    const switching = new NotificationTracker()
    switching.observe(snapshot({ status: 'running', inFlight: true }))
    const pendingApproval = { id: 'approval-replay', toolName: 'bash' }
    expect(switching.observe(snapshot({
      status: 'idle', switching: true, pendingApproval,
      items: [{ kind: 'turn-end', outcome: 'completed' }],
    }))).toEqual([])
    // Once switching ends, the request seen during it does not fire late; live turns still do.
    expect(switching.observe(snapshot({ status: 'idle', switching: false, pendingApproval }))).toEqual([])
    switching.observe(snapshot({ status: 'running', inFlight: true, switching: false }))
    expect(switching.observe(snapshot({
      status: 'idle', switching: false, items: [{ kind: 'turn-end', outcome: 'completed' }],
    }))).toEqual([{ kind: 'turn-complete', title: 'dsh-tui (project)', body: 'Turn complete' }])

    // Session change from a busy session to an idle replayed one: silent.
    const switched = new NotificationTracker()
    switched.observe(snapshot({ sessionId: 'old', status: 'running', inFlight: true }))
    expect(switched.observe(snapshot({
      sessionId: 'new', status: 'idle', inFlight: false,
      items: [{ kind: 'turn-end', outcome: 'completed' }],
      pendingApproval: { id: 'approval-new-session', toolName: 'bash' },
    }))).toEqual([])
    expect(switched.observe(snapshot({
      sessionId: 'new', status: 'idle', inFlight: false,
      pendingApproval: { id: 'approval-new-session', toolName: 'bash' },
    }))).toEqual([])
  })
})

function scratchConfig(): { home: string; env: NodeJS.ProcessEnv; dir: string; file: string } {
  const home = mkdtempSync(join(tmpdir(), 'dsh-tui-notify-config-'))
  const env: NodeJS.ProcessEnv = {
    HOME: home,
    XDG_CONFIG_HOME: join(home, '.config'),
    XDG_STATE_HOME: join(home, 'state'),
  }
  const dir = join(home, '.config', 'dsh-tui')
  return { home, env, dir, file: join(dir, 'config.toml') }
}

describe('config.toml notify persistence', () => {
  it('loads a missing config as auto and saves/loads a round-trip', () => {
    const { env, file, dir } = scratchConfig()
    expect(loadNotifyConfig(env)).toEqual({ notify: 'auto', configured: false, warnings: [] })
    expect(loadNotifyMode(env)).toBe('auto')
    expect(saveNotifyMode('osc777', env)).toEqual({ ok: true })
    expect(statSync(dir).mode & 0o777).toBe(0o700)
    expect(statSync(file).mode & 0o777).toBe(0o600)
    expect(readdirSync(dir)).toEqual(['config.toml'])
    expect(loadNotifyConfig(env)).toEqual({ notify: 'osc777', configured: true, warnings: [] })
    expect(readFileSync(file, 'utf8')).toContain('notify = "osc777"')
    // Updating rewrites the same key rather than appending a duplicate.
    expect(saveNotifyMode('osc9', env)).toEqual({ ok: true })
    expect(readFileSync(file, 'utf8').match(/notify\s*=/g)).toHaveLength(1)
    expect(loadNotifyMode(env)).toBe('osc9')
  })

  it('preserves comments, targets, themes and layout keys across serialization', () => {
    const { env, dir, file } = scratchConfig()
    mkdirSync(dir, { recursive: true })
    const original = [
      'default = "flare"',
      '# keep this comment',
      '',
      '[ui]',
      'theme = "dark"',
      'rail = "spineless"',
      '',
      '[themes.mine]',
      'extends = "nord"',
      'accent = "#FF9E64"',
      '',
      '[targets.flare]',
      'profile = "flare"',
      'model = "local-model"',
      '',
    ].join('\n')
    writeFileSync(file, original, 'utf8')
    expect(saveNotifyMode('bel', env)).toEqual({ ok: true })
    const stored = readFileSync(file, 'utf8')
    expect(stored).toContain('# keep this comment')
    expect(stored).toContain('default = "flare"')
    expect(stored).toContain('[themes.mine]')
    expect(stored).toContain('[targets.flare]')
    expect(stored).toContain('theme = "dark"')
    expect(stored).toContain('notify = "bel"')
    expect(loadConfigDefault(env)).toBe('flare')
    expect(loadNotifyMode(env)).toBe('bel')
    const themeConfig = loadThemeConfig(env)
    expect(themeConfig.ui.notify).toBe('bel')
    expect(themeConfig.ui.rail).toBe('spineless')
    expect(themeConfig.warnings).toEqual([])
    expect(saveNotifyMode('osc777', env)).toEqual({ ok: true })
    const updated = readFileSync(file, 'utf8')
    expect(updated).toContain('notify = "osc777"')
    expect(updated.match(/notify\s*=/g)).toHaveLength(1)
    expect(updated).toContain('# keep this comment')
  })

  it('falls back to auto for invalid or wrongly-typed values, in config.toml and the theme loader', () => {
    const { env, dir, file } = scratchConfig()
    mkdirSync(dir, { recursive: true })
    writeFileSync(file, '[ui]\nnotify = "loud"\n', 'utf8')
    const invalid = loadNotifyConfig(env)
    expect(invalid.notify).toBe('auto')
    expect(invalid.configured).toBe(true)
    expect(invalid.warnings.some(line => line.includes('ui.notify') && /falling back to auto/.test(line))).toBe(true)
    expect(loadNotifyMode(env)).toBe('auto')
    const loaded = loadThemeConfig(env)
    expect(loaded.ui.notify).toBe('auto')
    expect(loaded.warnings.some(line => line.includes('ui.notify'))).toBe(true)

    writeFileSync(file, '[ui]\nnotify = 42\n', 'utf8')
    expect(loadNotifyMode(env)).toBe('auto')
    expect(loadThemeConfig(env).ui.notify).toBe('auto')

    // Saving normalizes an invalid mode to auto too.
    expect(updateConfigTomlNotify('[ui]\nnotify = "bel"\n', 'bogus' as NotifyMode)).toContain('notify = "auto"')
  })

  it('accepts a top-level notify key and preserves it on save', () => {
    const { env, dir, file } = scratchConfig()
    mkdirSync(dir, { recursive: true })
    writeFileSync(file, 'default = "dsh-tui"\nnotify = "osc9"\n', 'utf8')
    expect(loadNotifyMode(env)).toBe('osc9')
    expect(saveNotifyMode('bel', env)).toEqual({ ok: true })
    const stored = readFileSync(file, 'utf8')
    expect(stored).toContain('notify = "bel"')
    expect(stored).toContain('default = "dsh-tui"')
    expect(loadNotifyMode(env)).toBe('bel')
  })

  it('handles an inline ui table and non-default line endings', () => {
    const { env, dir, file } = scratchConfig()
    mkdirSync(dir, { recursive: true })
    writeFileSync(file, 'ui = { theme = "dark" }\r\n[targets.flare]\r\nprofile = "flare"\r\n', 'utf8')
    const updated = updateConfigTomlNotify(readFileSync(file, 'utf8'), 'osc777')
    expect(updated).toContain('\r\n')
    const parsed = loadThemeConfig(env)
    expect(parsed.ui.theme).toBe('dark')
    // Save the updated text and verify the loader sees the new mode.
    writeFileSync(file, updated, 'utf8')
    expect(loadNotifyMode(env)).toBe('osc777')
    expect(saveNotifyMode('bel', env)).toEqual({ ok: true })
    expect(loadNotifyMode(env)).toBe('bel')
  })

  it('reports malformed config on load and refuses to overwrite it on save', () => {
    const { env, dir, file } = scratchConfig()
    mkdirSync(dir, { recursive: true })
    const broken = 'not = [valid\n'
    writeFileSync(file, broken, 'utf8')
    const loaded = loadNotifyConfig(env)
    expect(loaded.notify).toBe('auto')
    expect(loaded.warnings.some(line => /could not be parsed/.test(line))).toBe(true)
    const saved = saveNotifyMode('bel', env)
    expect(saved.ok).toBe(false)
    expect(readFileSync(file, 'utf8')).toBe(broken)
    expect(() => updateConfigTomlNotify(broken, 'bel')).toThrow(/could not be parsed/)
  })

  it('round-trips preferences.notify, drops invalid values and resolves startup precedence', () => {
    const { env } = scratchConfig()
    expect(savePreferences({ theme: 'dark', notify: 'osc9' }, env)).toEqual({ ok: true })
    expect(loadPreferences(env)).toEqual({ prefs: { theme: 'dark', notify: 'osc9' } })
    expect(updatePreferences({ notify: 'off' }, env)).toEqual({ ok: true })
    expect(loadPreferences(env).prefs.notify).toBe('off')
    writeFileSync(join(env.HOME!, 'state', 'dsh-tui', 'preferences.json'), JSON.stringify({ notify: 'loud' }), 'utf8')
    expect(loadPreferences(env)).toEqual({ prefs: {} })

    expect(resolveStartupPreferences({}, {}, {}).notify).toBe('auto')
    expect(resolveStartupPreferences({}, { notify: 'bel' }, {}).notify).toBe('bel')
    expect(resolveStartupPreferences({ notify: 'osc9' }, { notify: 'bel' }, {}).notify).toBe('osc9')
  })
})

describe('App/controller notification integration', () => {
  let checkpointSpy: ReturnType<typeof vi.spyOn>

  beforeEach(() => {
    checkpointSpy = vi.spyOn(checkpointState, 'captureTurnCheckpoint')
      .mockResolvedValue({ ok: false, skipped: true })
  })

  afterEach(() => {
    checkpointSpy.mockRestore()
  })

  interface MountOptions {
    fullscreen?: boolean
    initialPreferences?: {
      theme?: 'auto' | 'dark' | 'light'
      thinking?: 'titles' | 'full' | 'off'
      mouse?: boolean
      expanded?: boolean
      notify?: NotifyMode
    }
    initialNotify?: NotifyMode
    persistPreferences?: (prefs: Record<string, unknown>) => { ok: boolean; error?: string }
    persistNotify?: (mode: NotifyMode) => { ok: boolean; error?: string }
    notificationOptions?: { env?: NodeJS.ProcessEnv; isTTY?: boolean; write?: (sequence: string) => void }
  }

  function mountApp(controller: SessionController, options: MountOptions = {}): {
    app: ReturnType<typeof render>
    stdin: PassThrough
    stdout: Capture
    writes: string[]
  } {
    const stdin = fakeStdin()
    const stdout = new Capture()
    stdout.columns = 100
    stdout.rows = 30
    const writes: string[] = []
    const notificationOptions = options.notificationOptions ?? {
      env: {}, isTTY: true, write: (sequence: string) => { writes.push(sequence) },
    }
    const app = render(React.createElement(App, {
      controller, targetName: 'test', fullscreen: options.fullscreen === true,
      initialPreferences: options.initialPreferences ?? {},
      ...(options.initialNotify === undefined ? {} : { initialNotify: options.initialNotify }),
      persistPreferences: options.persistPreferences ?? (() => ({ ok: true })),
      persistNotify: options.persistNotify ?? (() => ({ ok: true })),
      notificationOptions,
    }), {
      stdout: stdout as unknown as NodeJS.WritableStream,
      stdin: stdin as unknown as NodeJS.ReadableStream,
      stderr: new Capture() as unknown as NodeJS.WritableStream,
      exitOnCtrlC: false,
      interactive: false,
      patchConsole: false,
    })
    return { app, stdin, stdout, writes }
  }

  function liveCompletedTurn(fake: ReturnType<typeof makeFakeConnection>, sessionId: string, reason: unknown = { kind: 'completed' }): void {
    fake.notify('session.status', { sessionId, status: 'running' })
    fake.notify('session.event', { sessionId, event: { type: 'turn/end', data: { reason } } })
    fake.notify('session.status', { sessionId, status: 'idle' })
  }

  it('fires on live turn completion and turn failure, using the configured protocol and cwd title', async () => {
    const fake = makeFakeConnection({}, { target: { cwd: '/tmp/notify-project' } })
    const controller = new SessionController(fake.connection)
    const sessionId = controller.getSnapshot().sessionId
    const { app, writes } = mountApp(controller, { initialPreferences: { notify: 'osc777' } })
    await tick()

    liveCompletedTurn(fake, sessionId)
    await tick()
    expect(writes).toEqual(['\x1b]777;notify;dsh-tui (notify-project);Turn complete\x07'])

    liveCompletedTurn(fake, sessionId, { kind: 'error', error: { message: 'boom' } })
    await tick()
    expect(writes).toEqual([
      '\x1b]777;notify;dsh-tui (notify-project);Turn complete\x07',
      '\x1b]777;notify;dsh-tui (notify-project);Turn failed\x07',
    ])
    app.unmount()
    await tick()
  })

  it('resolves auto via the injected terminal environment (OSC 9 for iTerm)', async () => {
    const fake = makeFakeConnection({}, { target: { cwd: '/tmp/proj' } })
    const controller = new SessionController(fake.connection)
    const sessionId = controller.getSnapshot().sessionId
    const { app, writes } = mountApp(controller, {
      initialPreferences: { notify: 'auto' },
      notificationOptions: { env: { TERM_PROGRAM: 'iTerm.app' }, isTTY: true, write: s => { writes.push(s) } },
    })
    await tick()
    liveCompletedTurn(fake, sessionId)
    await tick()
    expect(writes).toEqual(['\x1b]9;dsh-tui (proj): Turn complete\x07'])
    app.unmount()
    await tick()
  })

  it('notifies on new approvals, deduplicated by approval.id, without raw commands or secrets', async () => {
    const fake = makeFakeConnection({}, { target: { cwd: '/tmp/proj' } })
    const controller = new SessionController(fake.connection)
    const sessionId = controller.getSnapshot().sessionId
    const { app, writes } = mountApp(controller, { initialPreferences: { notify: 'osc9' } })
    await tick()

    const firstPending = fake.request('approval/request', {
      sessionId, callId: 'c1', toolName: 'bash', reason: 'run cat .env SECRET=raw-command',
    })
    await tick()
    expect(writes).toHaveLength(1)
    expect(writes[0]).toContain('Approval needed: bash')
    expect(writes[0]).not.toContain('SECRET')
    expect(writes[0]).not.toContain('cat .env')

    // Re-render/state update framing the same approval does not double-fire.
    fake.notify('session.event', { sessionId, event: { type: 'session/title', data: { title: 'renamed' } } })
    await tick()
    expect(writes).toHaveLength(1)

    controller.answerApproval('rejected')
    await expect(firstPending).resolves.toEqual({ outcome: 'rejected' })

    const secondPending = fake.request('approval/request', { sessionId, toolName: 'read' })
    await tick()
    expect(writes).toHaveLength(2)
    expect(writes[1]).toContain('Approval needed: read')
    controller.answerApproval('allowed-once')
    await expect(secondPending).resolves.toEqual({ outcome: 'allowed-once' })
    app.unmount()
    await tick()
  })

  it('notifies once for a blocking user question and dedupes by its controller id', async () => {
    const fake = makeFakeConnection({}, { target: { cwd: '/tmp/proj' } })
    const controller = new SessionController(fake.connection)
    const sessionId = controller.getSnapshot().sessionId
    const { app, writes } = mountApp(controller, { initialPreferences: { notify: 'osc9' } })
    await tick()

    const firstPending = fake.request('user-question/ask', {
      sessionId, requestId: 'r1', questions: [{ id: 'q1', question: 'Proceed?' }],
    })
    await tick()
    expect(writes).toHaveLength(1)
    expect(writes[0]).toContain('Input needed')
    const question = controller.getSnapshot().pendingQuestion
    expect(question?.id).toBeDefined()

    fake.notify('session.event', { sessionId, event: { type: 'session/title', data: { title: 'renamed' } } })
    await tick()
    expect(writes).toHaveLength(1)

    controller.answerQuestion([{ id: 'q1', selected: ['Yes'] }])
    await expect(firstPending).resolves.toEqual({ answers: [{ id: 'q1', selected: ['Yes'] }] })

    const secondPending = fake.request('user-question/ask', {
      sessionId, requestId: 'r2', questions: [{ id: 'q2', question: 'Again?' }],
    })
    await tick()
    expect(writes).toHaveLength(2)
    expect(writes[1]).toContain('Input needed')
    controller.cancelQuestion()
    await expect(secondPending).resolves.toEqual({ cancelled: true })
    app.unmount()
    await tick()
  })

  it('never fires while notify is off or stdout is not a TTY', async () => {
    const offFake = makeFakeConnection({}, { target: { cwd: '/tmp/proj' } })
    const offController = new SessionController(offFake.connection)
    const offSession = offController.getSnapshot().sessionId
    const off = mountApp(offController, { initialPreferences: { notify: 'off' } })
    await tick()
    liveCompletedTurn(offFake, offSession)
    await tick()
    expect(off.writes).toEqual([])
    off.app.unmount()
    await tick()

    // Capture.isTTY is false: isTTY is left unset so the App's stdout TTY gate governs.
    const fake = makeFakeConnection({}, { target: { cwd: '/tmp/proj' } })
    const controller = new SessionController(fake.connection)
    const sessionId = controller.getSnapshot().sessionId
    const writes: string[] = []
    const nonTty = mountApp(controller, {
      initialPreferences: { notify: 'bel' },
      notificationOptions: { env: {}, write: sequence => { writes.push(sequence) } },
    })
    await tick()
    liveCompletedTurn(fake, sessionId)
    fake.request('approval/request', { sessionId, toolName: 'bash' })
    await tick()
    expect(writes).toEqual([])
    nonTty.app.unmount()
    await tick()
  })

  it('suppresses notifications during /resume history replay', async () => {
    const events = [
      { type: 'turn/start', time: 1000, data: { turn: 1 } },
      { type: 'user/message', time: 1001, data: { content: [{ type: 'text', text: 'earlier' }] } },
      { type: 'turn/end', time: 2000, data: { reason: { kind: 'completed' } } },
    ]
    const fake = makeFakeConnection({
      'session/resume': () => ({}),
      'session/history': () => ({
        sessionId: 'old-session', header: { cwd: '/tmp/proj' }, total: events.length, events, nextCursor: null,
      }),
      'session/working-directory/get': () => ({ cwd: '/tmp/proj' }),
      'session/set-config': () => ({ selection: { provider: 'flare', model: 'local-model' } }),
      'session/close': () => ({ closed: true }),
    }, { target: { cwd: '/tmp/proj' } })
    const controller = new SessionController(fake.connection)
    const { app, writes } = mountApp(controller, { initialPreferences: { notify: 'osc777' } })
    await tick()
    await controller.resumeSession('old-session')
    await tick()
    expect(controller.getSnapshot().items.some(item => item.kind === 'turn-end')).toBe(true)
    expect(writes).toEqual([])
    app.unmount()
    await tick()
  })

  it('suppresses notifications during /rewind replay', async () => {
    const log = [
      { type: 'turn/start', time: 1, data: { turn: 1 } },
      { type: 'user/message', time: 2, data: { content: [{ type: 'text', text: 'one' }] } },
      { type: 'turn/end', time: 3, data: { reason: { kind: 'completed' } } },
      { type: 'turn/start', time: 4, data: { turn: 2 } },
      { type: 'user/message', time: 5, data: { content: [{ type: 'text', text: 'two' }] } },
      { type: 'turn/end', time: 6, data: { reason: { kind: 'completed' } } },
    ]
    const fake = makeFakeConnection({
      'session/fork': () => ({ sessionId: 'child-session' }),
      'session/history': () => ({ sessionId: 'child-session', header: { cwd: '/tmp/proj' }, total: log.length, events: log, nextCursor: null }),
      'session/working-directory/get': () => ({ cwd: '/tmp/proj' }),
      'session/resume': () => ({}),
      'session/set-config': () => ({ selection: { provider: 'flare', model: 'local-model' } }),
      'session/close': () => ({ closed: true }),
    }, { target: { cwd: '/tmp/proj' }, methods: [...FLARE_BRIDGE_METHODS, 'session/fork'] })
    const controller = new SessionController(fake.connection)
    const sessionId = controller.getSnapshot().sessionId
    const { app, writes } = mountApp(controller, { initialPreferences: { notify: 'bel' } })
    await tick()
    // Two real live turns, both notified.
    liveCompletedTurn(fake, sessionId)
    await tick()
    liveCompletedTurn(fake, sessionId)
    await tick()
    expect(writes).toEqual(['\x07', '\x07'])
    writes.length = 0
    await controller.rewindSession(1, { restoreTree: false })
    await tick()
    expect(controller.getSnapshot().sessionId).toBe('child-session')
    expect(writes).toEqual([])
    app.unmount()
    await tick()
  })

  it('suppresses the idle transition after a user Esc cancel, while a later live turn still notifies', async () => {
    const fake = makeFakeConnection({}, { target: { cwd: '/tmp/proj' } })
    const controller = new SessionController(fake.connection)
    const sessionId = controller.getSnapshot().sessionId
    const { app, stdin, writes } = mountApp(controller, { initialPreferences: { notify: 'bel' } })
    await tick()

    fake.notify('session.status', { sessionId, status: 'running' })
    await tick()
    stdin.write('\x1b')
    await escSettle()
    expect(fake.calls.some(call => call[0] === 'session/cancel')).toBe(true)
    fake.notify('session.event', { sessionId, event: { type: 'turn/end', data: { reason: { kind: 'aborted' } } } })
    fake.notify('session.status', { sessionId, status: 'idle' })
    await tick()
    expect(writes).toEqual([])

    // A subsequent real completion notifies normally.
    liveCompletedTurn(fake, sessionId)
    await tick()
    expect(writes).toEqual(['\x07'])
    app.unmount()
    await tick()
  })

  it('suppresses an aborted turn when the controller is cancelled outside Esc', async () => {
    const fake = makeFakeConnection({}, { target: { cwd: '/tmp/proj' } })
    const controller = new SessionController(fake.connection)
    const sessionId = controller.getSnapshot().sessionId
    const { app, writes } = mountApp(controller, { initialPreferences: { notify: 'bel' } })
    await tick()
    fake.notify('session.status', { sessionId, status: 'running' })
    await tick()
    await controller.cancel()
    fake.notify('session.event', { sessionId, event: { type: 'turn/end', data: { reason: { kind: 'interrupted' } } } })
    fake.notify('session.status', { sessionId, status: 'idle' })
    await tick()
    expect(writes).toEqual([])
    app.unmount()
    await tick()
  })

  it('/config exposes a Notifications row that cycles and persists all modes live', async () => {
    const fake = makeFakeConnection({}, { target: { cwd: '/tmp/proj' } })
    const controller = new SessionController(fake.connection)
    const saved: Array<Record<string, unknown>> = []
    const notifySaved: NotifyMode[] = []
    const { app, stdin, stdout } = mountApp(controller, {
      persistPreferences: prefs => { saved.push(prefs); return { ok: true } },
      persistNotify: mode => { notifySaved.push(mode); return { ok: true } },
      initialPreferences: { theme: 'auto', thinking: 'titles', mouse: true, expanded: false },
    })
    await tick()
    stdin.write('/config')
    await tick()
    stdin.write('\r')
    await tick()
    // Nine rows below Theme sit between it and the appended Notifications row.
    for (let index = 0; index < 9; index += 1) {
      stdin.write('\x1b[B')
      await tick()
    }
    for (let index = 0; index < 5; index += 1) {
      stdin.write('\r')
      await tick()
    }
    expect(notifySaved).toEqual(['off', 'bel', 'osc9', 'osc777', 'auto'])
    expect(saved.at(-1)?.notify).toBe('auto')
    expect(saved.map(entry => entry.notify)).toEqual(['off', 'bel', 'osc9', 'osc777', 'auto'])
    // Every save still carries the untouched preferences beside the new notify value.
    for (const entry of saved) {
      expect(entry).toMatchObject({ theme: 'auto', thinking: 'titles', mouse: true, expanded: false })
    }
    app.unmount()
    await tick()
    expect(stdout.lastFrame()).toContain('Notifications')
  })

  it('keeps notifications out of the headless exec path (which never mounts App)', () => {
    for (const relative of ['src/cli.ts', 'src/commands/exec.ts', 'src/commands/raw.ts', 'src/commands/probe.ts']) {
      const source = readFileSync(new URL(`../${relative}`, import.meta.url), 'utf8')
      expect(source, relative).not.toContain('ui/App')
      expect(source, relative).not.toContain('core/notify')
    }
  })
})
