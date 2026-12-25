/**
 * Where dsh-tui keeps its per-user state (preferences, prompt history, checkpoints,
 * exported transcripts).
 *
 * `$XDG_STATE_HOME` is honoured only when it actually names a directory: a base system
 * that exports `XDG_STATE_HOME=` (empty) would otherwise turn every state path into a
 * RELATIVE one — `dsh-tui/preferences.json` inside whatever the process happened to be
 * running in, scattering state files into the user's workspace and the rewind checkpoints
 * with them. An empty or relative value falls back to `~/.local/state`, the XDG default.
 */
import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'

/**
 * The validated XDG state base: `$XDG_STATE_HOME` when it is a non-empty absolute path,
 * otherwise `$HOME/.local/state` (`~` when HOME is unset or empty).
 */
export function stateBaseDir(env: NodeJS.ProcessEnv = process.env): string {
  const xdg = env.XDG_STATE_HOME
  if (typeof xdg === 'string' && xdg.length > 0 && isAbsolute(xdg)) return xdg
  const home = typeof env.HOME === 'string' && env.HOME.length > 0 ? env.HOME : homedir()
  return join(home, '.local', 'state')
}

/** dsh-tui's own directory under the state base (`$XDG_STATE_HOME/dsh-tui`). */
export function stateDir(env: NodeJS.ProcessEnv = process.env): string {
  return join(stateBaseDir(env), 'dsh-tui')
}
