import { describe, expect, it } from 'vitest'
import {
  collectDoctorReport,
  doctorCardLines,
  formatDoctorReport,
  runDoctor,
  type DoctorExec,
  type DoctorFs,
  type DoctorOptions,
  type DoctorReport,
} from '../src/commands/doctor.js'

const HOME = '/home/tester'
const DSH_HOME = `${HOME}/.dsh`
const CONFIG_FILE = `${HOME}/.config/dsh-tui/config.toml`

function fakeFs(
  files: Record<string, string>,
  dirs: string[],
): DoctorFs {
  const dirSet = new Set(dirs)
  return {
    exists: path => Object.prototype.hasOwnProperty.call(files, path) || dirSet.has(path),
    isFile: path => Object.prototype.hasOwnProperty.call(files, path),
    isDirectory: path => dirSet.has(path),
    size: path => {
      const content = files[path]
      if (content === undefined) throw new Error(`ENOENT: ${path}`)
      return Buffer.byteLength(content, 'utf8')
    },
    read: path => {
      const content = files[path]
      if (content === undefined) throw new Error(`ENOENT: ${path}`)
      return content
    },
    readDir: path => {
      if (!dirSet.has(path)) throw new Error(`ENOENT: ${path}`)
      return Object.keys(files).filter(file => file.startsWith(`${path}/`) && !file.slice(path.length + 1).includes('/'))
        .map(file => file.slice(path.length + 1))
        .concat([...dirSet].filter(dir => dir.startsWith(`${path}/`) && !dir.slice(path.length + 1).includes('/'))
          .map(dir => dir.slice(path.length + 1)))
    },
  }
}

function healthyOptions(overrides: Partial<DoctorOptions> = {}): DoctorOptions {
  const files = {
    [CONFIG_FILE]: 'default = "dsh-tui"\n[ui]\nrail = "freehand"\nnotify = "auto"\n',
  }
  const dirs = [
    DSH_HOME,
    `${DSH_HOME}/profiles`,
    `${DSH_HOME}/profiles/dsh-tui`,
    `${DSH_HOME}/profiles/flare`,
    `${DSH_HOME}/profiles/node_modules`,
  ]
  const env: NodeJS.ProcessEnv = {
    HOME,
    XDG_CONFIG_HOME: `${HOME}/.config`,
    DSH_HOME,
    PATH: '/usr/local/bin:/usr/bin',
    TERM: 'xterm-256color',
    TERM_PROGRAM: 'iTerm.app',
  }
  const executables: Record<string, string> = {
    dsh: '/usr/local/bin/dsh',
    git: '/usr/bin/git',
    unshare: '/usr/bin/unshare',
    'wl-copy': '/usr/bin/wl-copy',
  }
  const exec: DoctorExec = (command) => {
    if (command.endsWith('dsh')) return { ok: true, stdout: '0.4.0-rc.1\n' }
    if (command.endsWith('git')) return { ok: true, stdout: 'git version 2.45.0\n' }
    return { ok: false, error: `unexpected command ${command}` }
  }
  return {
    env,
    platform: 'linux',
    nodeVersion: '24.4.1',
    stdinIsTTY: true,
    stdoutIsTTY: true,
    fs: fakeFs(files, dirs),
    findExecutable: command => executables[command],
    exec,
    ...overrides,
  }
}

function check(report: ReturnType<typeof collectDoctorReport>, id: string) {
  return report.checks.find(entry => entry.id === id)
}

function cardText(report: DoctorReport): string {
  return doctorCardLines(report)
    .map(line => line.map(span => span.text).join(''))
    .join('\n')
}

describe('dst doctor report', () => {
  it('reports all seven checks as ok on a healthy machine', async () => {
    const report = collectDoctorReport(healthyOptions())
    expect(report.ok).toBe(true)
    expect(report.checks.map(entry => entry.id)).toEqual([
      'node', 'dsh', 'dsh-home', 'git', 'clipboard', 'terminal', 'overlayfs',
    ])
    expect(report.checks.every(entry => entry.status === 'ok')).toBe(true)
    expect(check(report, 'node')?.summary).toContain('24.4.1')
    expect(check(report, 'dsh')?.summary).toContain('0.4.0-rc.1')
    expect(check(report, 'dsh')?.summary).toContain('/usr/local/bin/dsh')
    expect(check(report, 'dsh-home')?.summary).toContain(DSH_HOME)
    expect(check(report, 'dsh-home')?.detail).toContain('profiles: dsh-tui, flare')
    expect(check(report, 'dsh-home')?.detail).not.toContain('node_modules')
    expect(check(report, 'dsh-home')?.detail).toContain('config.toml: parsed cleanly')
    expect(check(report, 'git')?.summary).toContain('git version 2.45.0')
    expect(check(report, 'clipboard')?.summary).toContain('wl-copy')
    expect(check(report, 'terminal')?.summary).toContain('TERM=xterm-256color')
    expect(check(report, 'terminal')?.summary).toContain('TERM_PROGRAM=iTerm.app')
    expect(check(report, 'terminal')?.detail).toContain('notifications: auto → osc9')
    expect(check(report, 'overlayfs')?.summary).toContain('unshare available')

    const output: string[] = []
    const code = await runDoctor({ ...healthyOptions(), write: text => { output.push(text) } })
    expect(code).toBe(0)
    expect(output.join('\n')).toContain('doctor: ok')
  })

  it('fails on Node.js < 24 and missing dsh, while warnings and info exit 0', async () => {
    const files = { [CONFIG_FILE]: 'default = 1\n' }
    const report = collectDoctorReport(healthyOptions({
      env: {
        HOME,
        XDG_CONFIG_HOME: `${HOME}/.config`,
        DSH_HOME,
        PATH: '/usr/bin',
        TERM: 'dumb',
      },
      nodeVersion: 'v22.11.0',
      stdinIsTTY: false,
      stdoutIsTTY: false,
      fs: fakeFs(files, []),
      findExecutable: () => undefined,
      exec: () => ({ ok: false }),
    }))
    expect(report.ok).toBe(false)
    expect(check(report, 'node')?.status).toBe('fail')
    expect(check(report, 'node')?.hint).toContain('Node.js')
    expect(check(report, 'dsh')?.status).toBe('fail')
    expect(check(report, 'dsh-home')?.status).toBe('warn')
    expect(check(report, 'dsh-home')?.detail).toContain('DSH_HOME directory not found')
    expect(check(report, 'dsh-home')?.detail).toContain('missing dsh-tui, flare')
    expect(check(report, 'git')?.status).toBe('warn')
    expect(check(report, 'clipboard')?.status).toBe('info')
    expect(check(report, 'clipboard')?.summary).toContain('OSC 52 fallback')
    expect(check(report, 'terminal')?.status).toBe('warn')
    expect(check(report, 'overlayfs')?.status).toBe('warn')

    const output: string[] = []
    const failedCode = await runDoctor({
      ...healthyOptions({
        nodeVersion: '22.11.0',
        findExecutable: () => undefined,
        exec: () => ({ ok: false }),
      }),
      write: text => { output.push(text) },
    })
    expect(failedCode).toBe(1)
    const text = output.join('\n')
    expect(text).toContain('[fail] Node.js')
    expect(text).toContain('[fail] dsh CLI')
    expect(text).toContain('[warn] git')
    expect(text).toContain('[info] Clipboard')
    expect(text).toContain('hint:')
    expect(text).toContain('doctor: failed')

    // Warnings alone (untested dsh, missing git/unshare, missing profile, bad config,
    // non-TTY, OSC 52 fallback) leave the hard requirements green and exit 0.
    const warned = collectDoctorReport(healthyOptions({
      env: {
        HOME,
        XDG_CONFIG_HOME: `${HOME}/.config`,
        DSH_HOME,
        PATH: '/usr/bin',
        TERM: 'dumb',
      },
      exec: (command) => {
        if (command.endsWith('dsh')) return { ok: true, stdout: '1.2.3\n' }
        return { ok: false, error: 'version unavailable' }
      },
      findExecutable: command => command === 'dsh' ? '/opt/dsh' : command === 'git' ? '/usr/bin/git' : undefined,
      fs: fakeFs(
        { [CONFIG_FILE]: '[ui]\nrail = "sideways"\n' },
        [DSH_HOME, `${DSH_HOME}/profiles`, `${DSH_HOME}/profiles/dsh-tui`],
      ),
      stdinIsTTY: false,
      stdoutIsTTY: false,
    }))
    expect(warned.ok).toBe(true)
    expect(check(warned, 'dsh')?.status).toBe('warn')
    expect(check(warned, 'dsh')?.summary).toContain('untested version')
    expect(check(warned, 'dsh')?.hint).toContain('0.3.x and 0.4.x')
    expect(check(warned, 'dsh-home')?.status).toBe('warn')
    expect(check(warned, 'dsh-home')?.detail).toContain('missing flare')
    expect(check(warned, 'dsh-home')?.detail).toContain('ui.rail')
    expect(check(warned, 'git')?.status).toBe('warn')
    expect(check(warned, 'terminal')?.status).toBe('warn')
    expect(check(warned, 'overlayfs')?.status).toBe('warn')
    const code: number[] = []
    const exitCode = await runDoctor({
      ...healthyOptions({
        env: {
          HOME,
          XDG_CONFIG_HOME: `${HOME}/.config`,
          DSH_HOME,
          TERM: 'dumb',
        },
        exec: (command) => command.endsWith('dsh') ? { ok: true, stdout: '1.2.3\n' } : { ok: false },
        findExecutable: command => command === 'dsh' ? '/opt/dsh' : undefined,
      }),
      write: text => { code.push(text.length) },
    })
    expect(exitCode).toBe(0)
    expect(code).toHaveLength(1)
  })

  it('passes active profile/cwd context and hands the redacted report to onReport', async () => {
    const apiKey = 'sk-supersecret-12345678'
    const env: NodeJS.ProcessEnv = {
      HOME,
      XDG_CONFIG_HOME: `${HOME}/.config`,
      DSH_HOME,
      PATH: '/usr/local/bin:/usr/bin',
      TERM: 'xterm-256color',
      TERM_PROGRAM: 'iTerm.app',
      DEEPSEEK_API_KEY: apiKey,
    }
    const options = healthyOptions({
      env,
      dshProfile: 'flare',
      cwd: `${HOME}/project`,
      exec: (command) => {
        if (command.endsWith('dsh')) return { ok: false, stderr: `version failed with ${apiKey}` }
        if (command.endsWith('git')) return { ok: true, stdout: 'git version 2.45.0\n' }
        return { ok: false }
      },
    })
    let reported: DoctorReport | undefined
    const writes: string[] = []
    const code = await runDoctor({
      ...options,
      onReport: report => { reported = report },
      write: text => { writes.push(text) },
    })
    expect(code).toBe(0)
    expect(reported?.ok).toBe(true)
    const home = check(reported!, 'dsh-home')
    expect(home?.detail).toContain('active dsh profile: flare')
    expect(home?.detail).toContain(`cwd: ${HOME}/project`)
    const card = cardText(reported!)
    expect(card).toContain('✓')
    expect(card).toContain('!')
    expect(card).toContain('[redacted]')
    for (const output of [writes.join('\n'), card, JSON.stringify(reported)]) {
      expect(output).not.toContain(apiKey)
    }
  })

  it('renders a bounded info card with styled ok/warn/fail/info badges', () => {
    const report: DoctorReport = {
      ok: false,
      checks: [
        { id: 'node', label: 'Node.js', status: 'ok', summary: 'Node.js 24.4.1' },
        { id: 'git', label: 'git', status: 'warn', summary: 'git not found on PATH', hint: 'install git' },
        {
          id: 'dsh', label: 'dsh CLI', status: 'fail', summary: 'dsh CLI not found on PATH',
          detail: 'first detail\nsecond detail',
        },
        { id: 'clipboard', label: 'Clipboard', status: 'info', summary: 'OSC 52 fallback' },
      ],
    }
    const rows = doctorCardLines(report)
    const text = cardText(report)
    expect(text).toContain('Doctor (4 checks · 1 ok · 1 warn · 1 fail · 1 info)')
    expect(text).toContain('Node.js 24.4.1')
    expect(text).toContain('git not found on PATH')
    expect(text).toContain('dsh CLI not found on PATH')
    expect(text).toContain('OSC 52 fallback')
    expect(text).toContain('first detail')
    expect(text).toContain('second detail')
    expect(text).toContain('hint: install git')
    expect(text).toContain('doctor: failed')
    const failRow = rows.find(line => line.some(span => span.text.includes('dsh CLI')))
    expect(failRow?.some(span => span.text === '✗' && span.color === 'err')).toBe(true)
    const okRow = rows.find(line => line.some(span => span.text.includes('Node.js')))
    expect(okRow?.some(span => span.text === '✓' && span.color === 'ok')).toBe(true)
    const warnRow = rows.find(line => line.some(span => span.text.includes('git')))
    expect(warnRow?.some(span => span.text === '!' && span.color === 'warn')).toBe(true)
    const infoRow = rows.find(line => line.some(span => span.text.includes('Clipboard')))
    expect(infoRow?.some(span => span.text === 'i' && span.color === 'dim')).toBe(true)

    expect(cardText({ ok: true, checks: [{ id: 'node', label: 'Node.js', status: 'ok', summary: 'ok' }] }))
      .toContain('doctor: ok')
    const many: DoctorReport = {
      ok: true,
      checks: Array.from({ length: 45 }, (_, index) => ({
        id: 'node', label: `check-${index}`, status: 'ok', summary: 'fine',
      })),
    }
    const manyText = cardText(many)
    expect(manyText).toContain('… +5 more')
    expect(doctorCardLines(many).length).toBeLessThanOrEqual(44)
    const longDetail: DoctorReport = {
      ok: true,
      checks: [{
        id: 'node', label: 'Node.js', status: 'ok', summary: 'ok',
        detail: Array.from({ length: 8 }, (_, index) => `line-${index}`).join('\n'),
      }],
    }
    expect(cardText(longDetail)).toContain('… +2 more')
  })

  it('warns on continuation profile, git, config parse and dsh version issues', () => {
    const unreadable = collectDoctorReport(healthyOptions({
      fs: fakeFs({}, [DSH_HOME, `${DSH_HOME}/profiles`, `${DSH_HOME}/profiles/dsh-tui`, `${DSH_HOME}/profiles/flare`]),
      findExecutable: command => command === 'dsh' ? '/opt/dsh' : '/usr/bin/git',
      exec: (command) => {
        if (command.endsWith('dsh')) return { ok: true, stdout: 'not a version\n' }
        return { ok: false, stderr: 'git exploded' }
      },
    }))
    expect(check(unreadable, 'dsh')?.status).toBe('warn')
    expect(check(unreadable, 'dsh')?.summary).toContain('version not recognized')
    expect(check(unreadable, 'git')?.status).toBe('warn')
    expect(check(unreadable, 'git')?.detail).toContain('git exploded')
    expect(check(unreadable, 'dsh-home')?.detail).toContain('config.toml: not present')
    expect(unreadable.ok).toBe(true)

    const malformed = collectDoctorReport(healthyOptions({
      fs: fakeFs({ [CONFIG_FILE]: 'default = "oops\n[ui\n' }, [
        DSH_HOME, `${DSH_HOME}/profiles`, `${DSH_HOME}/profiles/dsh-tui`, `${DSH_HOME}/profiles/flare`,
      ]),
    }))
    expect(check(malformed, 'dsh-home')?.status).toBe('warn')
    expect(check(malformed, 'dsh-home')?.detail).toContain('config.toml:')
    expect(check(malformed, 'dsh-home')?.hint).toContain(CONFIG_FILE)
  })

  it('handles non-Linux overlayfs skip, missing dsh config and invalid profile config', () => {
    const nonLinux = collectDoctorReport(healthyOptions({ platform: 'darwin' }))
    expect(check(nonLinux, 'overlayfs')?.status).toBe('ok')
    expect(check(nonLinux, 'overlayfs')?.summary).toContain('not Linux')
    expect(check(nonLinux, 'overlayfs')?.summary).toContain('skipped')

    const invalidProfiles = collectDoctorReport(healthyOptions({
      fs: fakeFs({ [CONFIG_FILE]: 'profiles = "not a table"\n' }, [
        DSH_HOME, `${DSH_HOME}/profiles`, `${DSH_HOME}/profiles/dsh-tui`, `${DSH_HOME}/profiles/flare`,
      ]),
    }))
    expect(check(invalidProfiles, 'dsh-home')?.status).toBe('warn')
    expect(check(invalidProfiles, 'dsh-home')?.detail).toContain('profiles')
  })

  it('reports the legacy [targets.*] rename and inner profile key in config diagnostics', () => {
    const legacy = collectDoctorReport(healthyOptions({
      fs: fakeFs({ [CONFIG_FILE]: '[targets.flare]\nprofile = "flare"\n' }, [
        DSH_HOME, `${DSH_HOME}/profiles`, `${DSH_HOME}/profiles/dsh-tui`, `${DSH_HOME}/profiles/flare`,
      ]),
    }))
    expect(check(legacy, 'dsh-home')?.status).toBe('warn')
    expect(check(legacy, 'dsh-home')?.detail).toContain('[targets.<name>] was renamed to [profiles.<name>]')
    expect(check(legacy, 'dsh-home')?.detail).toContain('dshProfile')

    const inner = collectDoctorReport(healthyOptions({
      fs: fakeFs({ [CONFIG_FILE]: '[profiles.quick]\nprofile = "flare"\n' }, [
        DSH_HOME, `${DSH_HOME}/profiles`, `${DSH_HOME}/profiles/dsh-tui`, `${DSH_HOME}/profiles/flare`,
      ]),
    }))
    expect(check(inner, 'dsh-home')?.status).toBe('warn')
    expect(check(inner, 'dsh-home')?.detail).toContain('profiles.quick.profile was renamed to dshProfile')
  })

  it('redacts credential values from every dynamic field and JSON output', async () => {
    const apiKey = 'sk-supersecret-12345678'
    const githubToken = 'ghp_supersecret123456'
    const env: NodeJS.ProcessEnv = {
      HOME,
      XDG_CONFIG_HOME: `${HOME}/.config`,
      DSH_HOME,
      PATH: '/usr/bin',
      TERM: 'xterm-256color',
      TERM_PROGRAM: 'WezTerm',
      DEEPSEEK_API_KEY: apiKey,
      GITHUB_TOKEN: githubToken,
    }
    const options = healthyOptions({
      env,
      exec: (command) => {
        if (command.endsWith('dsh')) {
          return { ok: false, stderr: `version failed with ${apiKey} and ${githubToken}` }
        }
        if (command.endsWith('git')) return { ok: true, stdout: 'git version 2.45.0\n' }
        return { ok: false }
      },
      fs: fakeFs(
        { [CONFIG_FILE]: `[ui]\nrail = "${apiKey}"\n` },
        [DSH_HOME, `${DSH_HOME}/profiles`, `${DSH_HOME}/profiles/dsh-tui`, `${DSH_HOME}/profiles/flare`],
      ),
    })
    const report = collectDoctorReport(options)
    const serialized = JSON.stringify(report)
    const text = formatDoctorReport(report)
    for (const output of [serialized, text]) {
      expect(output).not.toContain(apiKey)
      expect(output).not.toContain(githubToken)
      expect(output).toContain('[redacted]')
    }

    const writes: string[] = []
    const code = await runDoctor({ ...options, json: true, write: text => { writes.push(text) } })
    expect(code).toBe(0)
    expect(writes).toHaveLength(1)
    const parsed = JSON.parse(writes[0]!) as { ok: boolean; checks: Array<{ id: string; status: string }> }
    expect(parsed.ok).toBe(true)
    expect(parsed.checks).toHaveLength(7)
    expect(writes[0]).not.toContain(apiKey)
    expect(writes[0]).not.toContain(githubToken)
  })

  it('does not leak filesystem read errors or unexpected values', () => {
    const report = collectDoctorReport(healthyOptions({
      fs: {
        ...fakeFs({}, []),
        isDirectory: path => path === DSH_HOME || path === `${DSH_HOME}/profiles`,
        exists: path => path === CONFIG_FILE,
        read: () => { throw new Error('EACCES reading config') },
        readDir: () => ['dsh-tui', 'flare'],
        isFile: path => path === CONFIG_FILE,
      },
    }))
    const home = check(report, 'dsh-home')
    expect(home?.status).toBe('warn')
    expect(home?.detail).toContain('unreadable')
    expect(home?.hint).toContain(CONFIG_FILE)
  })
})
