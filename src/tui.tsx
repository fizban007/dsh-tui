import React from 'react'
import { render } from 'ink'
import { connect } from './dsh/connection.js'
import type { ConnectionMode } from './dsh/connection.js'
import { SessionController } from './ui/controller.js'
import { App } from './ui/App.js'
import type { ResolvedTarget } from './types.js'

export interface TuiOptions {
  target: ResolvedTarget
  mode: ConnectionMode
  bridgePath?: string
}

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
    })
  } catch (error) {
    console.error(`could not connect to ${options.target.name}: ${error instanceof Error ? error.message : String(error)}`)
    return 1
  }
  const controller = new SessionController(connection)
  const app = render(React.createElement(App, { controller, targetName: options.target.name }), { exitOnCtrlC: false })
  try {
    await app.waitUntilExit()
  } finally {
    await controller.close()
  }
  return 0
}
