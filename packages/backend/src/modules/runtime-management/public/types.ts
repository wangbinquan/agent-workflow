import type {
  RuntimeObservationIdentity,
  RuntimeProfile,
  RuntimeProfileInput,
  RuntimeProtocol,
} from '../domain/runtimeProfile'
export { EMPTY_RUNTIME_PROFILE } from '../domain/runtimeProfile'
export type {
  RuntimeKind,
  RuntimeObservationIdentity,
  RuntimeProfile,
  RuntimeProtocol,
  RuntimeView,
} from '../domain/runtimeProfile'

/** RFC-370: the platform's tested capabilities of each Agent profile in the
 * current CrewStation release (`/v3/business-execution/capabilities`). */
export interface HostedRuntimeCapabilities {
  readonly protocolVersion: 3
  readonly releaseId: string
  /** CS RFC-043: the platform upgrades a paused parent's task image. */
  readonly runtimeImageUpgrade?: 1
  /** CS RFC-043: the task image version this release declares; null when it
   * declares none. */
  readonly taskRuntimeImageVersionId?: string | null
  readonly agentProfiles: readonly {
    readonly agentProfileId: string
    readonly computeProfileId: string
    readonly profileRevision: number
    readonly capabilities: {
      readonly events: boolean
      readonly mcp: boolean
      readonly usage: 'none' | 'final' | 'incremental'
      readonly startupInventoryVersion?: 1
      readonly nativeConfigVersion?: 1
      readonly nativeModelMappingVersion?: 1
      readonly materialObjectsVersion?: 1
    }
  }[]
}

/** The existing diagnostic wire, independent of the process adapter's options. */
export interface RuntimeSmokeResult {
  readonly outcome:
    | 'conforms'
    | 'spawn-failed'
    | 'auth-missing'
    | 'network-blocked'
    | 'model-call-failed'
    | 'stream-nonconforming'
  readonly conforms: boolean
  readonly detail: string
  readonly capturedSessionId?: string
  readonly sawNonce: boolean
  readonly sawEnvelope: boolean
  readonly exitCode: number | null
}

// --- CRUD ------------------------------------------------------------------

export interface CreateRuntimeInput extends RuntimeProfileInput {
  name: string
  protocol: string
  binaryPath?: string | null
  /** RFC-154: config-dir injection overrides (validated; empty → NULL = default). */
  configDirEnv?: string | null
  configDirName?: string | null
  lastProbeJson?: string | null
  createdBy?: string | null
}

export interface UpdateRuntimeInput extends RuntimeProfileInput {
  binaryPath?: string | null
  /** RFC-154: config-dir injection overrides (validated; empty → NULL = default). */
  configDirEnv?: string | null
  configDirName?: string | null
  lastProbeJson?: string | null
}

export interface ResolvedRuntimeProfile extends RuntimeProfile {
  readonly name: string
  readonly protocol: RuntimeProtocol
  readonly binaryPath: string | null
  readonly configDir: { readonly env: string; readonly name: string }
  /** Absent for an unregistered protocol fallback; never infer an identity by name. */
  readonly observationIdentity?: RuntimeObservationIdentity
}

/**
 * RFC-671: what the tasks-list channel's frames carry beside them (the channel table's frame gate reads it; never on the
 * wire). Task Execution types its tasks-list topic with it.
 */
export type { TasksListBroadcastContext } from '../application/ports/tasksListContexts'
