export interface TargetSpec {
  /** dsh profile name (required for a usable target). */
  profile?: string
  /** DSH home directory; default $DSH_HOME or ~/.dsh. */
  dshHome?: string
  /** Working directory for the session; default process.cwd(). */
  cwd?: string
  provider?: string
  model?: string
  effort?: string
  /** Extra --patch overlays applied after our bridge overlay. */
  patches?: string[]
  /** Extra environment for the child. */
  env?: Record<string, string>
}

export interface ResolvedTarget {
  name: string
  profile: string
  dshHome: string
  cwd: string
  provider?: string
  model?: string
  effort?: string
  patches: string[]
  env: Record<string, string>
}

export interface DshRow {
  id: string
  name: string
  disabled: boolean
  config: Record<string, string>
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
}
