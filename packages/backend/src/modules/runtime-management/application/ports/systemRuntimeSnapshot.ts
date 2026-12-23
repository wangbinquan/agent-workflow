// RFC-730 (RFC-294 W4-E5 step one) — a system purpose's runtime, frozen for its consumer: the values one system-agent run
// of that purpose needs, and nothing that executes (no binary path, no material reference, no process handle). The run's
// executor re-binds the binary from the frozen name when it starts the run. It is the runtime half of workspace-insight's
// snapshot participants (the edge RFC-294 drew from workspace-insight to runtime-management); the NodeRun freeze
// (`RuntimeSelectionParticipantInTx`) stays scoped to a NodeRun transaction.

import type { RuntimeKind, RuntimeObservationIdentity } from '../../public/types'

/** The system purposes whose runtime is frozen through this participant (each resolves by its own historical rule). */
export type SystemRuntimePurpose = 'change-narrative'

export interface SystemRuntimeSelection {
  readonly purpose: SystemRuntimePurpose
  /** The purpose's configured runtime name (`changeNarrativeRuntime`), or null. */
  readonly runtimeName: string | null
  /** The configured default runtime, or null. */
  readonly defaultRuntime: string | null
}

export interface FrozenSystemRuntime {
  readonly purpose: SystemRuntimePurpose
  /** The resolved runtime name (an unknown or empty selection resolved to the built-in fallback). */
  readonly name: string
  readonly protocol: RuntimeKind
  readonly model: string | null
  readonly isSandbox: boolean
  readonly configDir: { readonly env: string; readonly name: string }
  /** Absent for an unregistered protocol fallback; never inferred by name. */
  readonly observationIdentity?: RuntimeObservationIdentity
}

export interface SystemRuntimeSnapshotParticipant {
  freeze(selection: SystemRuntimeSelection): Promise<FrozenSystemRuntime>
}
