import type { ResolvedTarget } from '../types.js'

export function dshBin(env: NodeJS.ProcessEnv = process.env): string {
  return env.DSH_TUI_DSH_BIN ?? 'dsh'
}

export function dshProcessEnv(target: ResolvedTarget, env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return { ...env, ...target.env, DSH_HOME: target.dshHome }
}
