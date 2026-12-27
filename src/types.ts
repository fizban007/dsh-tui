export interface ProfileSpec {
  /** dsh profile under $DSH_HOME/profiles; defaults to the profile name. */
  dshProfile?: string
  /** DSH home directory; default $DSH_HOME or ~/.dsh. */
  dshHome?: string
  /** Working directory for the session; default process.cwd(). */
  cwd?: string
  provider?: string
  model?: string
  effort?: string
  /** Extra --patch overlays, applied before our generated overlay so CLI flags win. */
  patches?: string[]
  /** Extra environment for the child. */
  env?: Record<string, string>
}

export interface ResolvedProfile {
  name: string
  dshProfile: string
  dshHome: string
  cwd: string
  provider?: string
  model?: string
  effort?: string
  patches: string[]
  env: Record<string, string>
}

/** Per-row config overrides, keyed by profile row id (from CLI flags). */
export type ConfigOverrides = Record<string, Record<string, unknown>>

export interface DshRow {
  id: string
  name: string
  disabled: boolean
  config: Record<string, string>
  /**
   * The row's `config:` block exactly as `dsh --dump-config` printed it (4-space
   * base indent, nested maps/lists and typed scalars intact). A row patch replaces
   * the whole config, so an override has to re-emit the rest of the row from here.
   */
  configBlock?: string[]
}

export interface ModelRoute {
  provider: string
  model: string
  reasoningEffort?: string
}

export interface ServerInfo {
  name?: string
  version?: string
}

export interface BridgeCapabilities {
  version?: number
  methods?: string[]
}

export interface SessionSummary {
  sessionId: string
  cwd: string
  createdAt: number
  updatedAt?: number
  live: boolean
  title?: string
  preview?: string
  /** Parent session id for a forked/rewind child (absent on root sessions). */
  parentSession?: string
}
