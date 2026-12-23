import React from 'react'
import { render } from 'ink'
import { connect } from './dsh/connection.js'
import type { ConnectionMode } from './dsh/connection.js'
import { SessionController } from './ui/controller.js'
import { App } from './ui/App.js'
import { plainTranscript } from './ui/lines.js'
import { PALETTES, detectTheme } from './ui/theme.js'
import type { ResolvedTarget } from './types.js'

export interface TuiOptions {
  target: ResolvedTarget
  mode: ConnectionMode
  bridgePath?: string
  progressPath?: string
  fullscreen?: boolean
  continueSession?: boolean
  resumeSessionId?: string
  /** Open the resume picker on mount (`--resume` without an id). */
  resumePicker?: boolean
}

const ENTER_ALT_SCREEN = '\x1b[?1049h\x1b[?1000h\x1b[?1002h\x1b[?1006h'
const LEAVE_ALT_SCREEN = '\x1b[?1006l\x1b[?1002l\x1b[?1000l\x1b[?1049l\x1b[?25h'

export async function runTui(options: TuiOptions): Promise<number> {
  if (process.stdin.isTTY !== true || process.stdout.isTTY !== true) {
    console.error('the interactive UI needs a TTY (try `dsh-tui raw <prompt>`)')
    return 2
  }
  let connection
  try {
    connection = await connect({
      target: options.target,
      mode: options.mode,
      ...(options.bridgePath === undefined ? {} : { bridgePath: options.bridgePath }),
      ...(options.progressPath === undefined ? {} : { progressPath: options.progressPath }),
    })
  } catch (error) {
    console.error(`could not connect to ${options.target.name}: ${error instanceof Error ? error.message : String(error)}`)
    return 1
  }
  const controller = new SessionController(connection)
  if (options.resumeSessionId !== undefined) {
    try {
      await controller.resumeSession(options.resumeSessionId)
    } catch (error) {
      controller.addNotice(`resume failed: ${error instanceof Error ? error.message : String(error)}`, 'err')
    }
  } else if (options.continueSession === true) {
    try {
      const sessions = await controller.listSessions({ cwd: options.target.cwd, limit: 1 })
      const latest = sessions[0]
      if (latest === undefined) controller.addNotice(`no session to continue in ${options.target.cwd} — starting a new one`, 'dim')
      else await controller.resumeSession(latest.sessionId)
    } catch (error) {
      controller.addNotice(`continue failed: ${error instanceof Error ? error.message : String(error)}`, 'err')
    }
  }
  const fullscreen = options.fullscreen === true
  let inAltScreen = false
  const leaveAltScreen = (): void => {
    if (!inAltScreen) return
    inAltScreen = false
    process.stdout.write(LEAVE_ALT_SCREEN)
  }
  if (fullscreen) {
    process.stdout.write(ENTER_ALT_SCREEN)
    inAltScreen = true
    process.once('exit', leaveAltScreen)
  }
  let exiting = false
  const onSignal = (): void => {
    if (exiting) { process.exit(1); return }
    exiting = true
    leaveAltScreen()
    const timer = setTimeout(() => { process.exit(1) }, 5000)
    timer.unref?.()
    void controller.close().finally(() => { clearTimeout(timer); process.exit(1) })
  }
  process.once('SIGTERM', onSignal)
  process.once('SIGHUP', onSignal)
  const app = render(React.createElement(App, {
    controller, targetName: options.target.name, fullscreen,
    startResumePicker: options.resumePicker === true,
  }), { exitOnCtrlC: false })
  try {
    await app.waitUntilExit()
  } finally {
    await controller.close()
    process.off('SIGTERM', onSignal)
    process.off('SIGHUP', onSignal)
    if (fullscreen) {
      leaveAltScreen()
      const dump = plainTranscript(controller.getSnapshot(), process.stdout.columns ?? 100, PALETTES[detectTheme()])
      if (dump.length > 0) process.stdout.write(dump + '\n')
    }
  }
  return 0
}
