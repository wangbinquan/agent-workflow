import type { NodeRunConfigView } from '../../domain/nodeRunSnapshot'
import type { RuntimeConfigDirProfile } from '@agent-workflow/shared'

import type {
  RuntimeKind,
  RuntimeProfile,
  RuntimeObservationIdentity,
} from '@/modules/runtime-management/public/types'

export type FrozenNodeRunRuntimeRecord = Pick<
  NodeRunConfigView,
  'runtime' | 'runtimeBinary' | 'runtimeParamsJson'
>

export interface FrozenNodeRunRuntime {
  readonly protocol: RuntimeKind
  readonly binary: string | null
  readonly params: RuntimeProfile
  readonly configDir: RuntimeConfigDirProfile
  readonly observationIdentity?: RuntimeObservationIdentity
}

/** Provider-neutral read/freeze boundary for a node run's immutable runtime. */
export interface NodeRunRuntimePersistence {
  withSelection<T>(
    nodeRunId: string,
    body: (session: NodeRunRuntimeSelectionSession) => Promise<T>,
  ): Promise<T>
  findBySessionId(sessionId: string): Promise<FrozenNodeRunRuntimeRecord | null>
}

/** Task required port. The implementation owns the transaction, NodeRun and ownership fence. */
export interface NodeRunRuntimeSelectionSession {
  load(): Promise<FrozenNodeRunRuntimeRecord | null>
  select(
    agentRuntime: string | null | undefined,
    defaultRuntime: string | null | undefined,
  ): Promise<FrozenNodeRunRuntime>
  freeze(input: {
    readonly nodeRunId: string
    readonly runtime: RuntimeKind
    readonly runtimeBinary: string | null
    readonly runtimeParamsJson: string
  }): Promise<void>
}
