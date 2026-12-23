import type { NodeRunMintGeneration } from '../nodeRunMintIdentity'
import type { TaskStatus } from '@agent-workflow/shared'

import type { TaskExecutionContextRef } from './taskExecutionTopology'

/**
 * RFC-722 (RFC-294 W9-C2 step 2): the ids a lifecycle write a task command makes in its own call carries (RFC-663's
 * convention: correlation = the context's correlation id, causation = the command's operation id). Internal writers
 * leave it out and their event keeps both ids null; the operation ref and the event group stay the lifecycle defaults.
 */
export interface TaskRuntimeLifecycleEventIdentity {
  readonly correlationRef: string
  readonly causationRef: string
}

export interface TaskRuntimeLifecycleMutation {
  readonly finishedAt?: number | null
  readonly errorSummary?: string | null
  readonly errorMessage?: string | null
  readonly failedNodeId?: string | null
}

/** Scheduler-owned task lifecycle CAS. The adapter owns provider fencing,
 * running-time accounting, workspace-prune admission and committed events. */
export interface TaskRuntimeLifecyclePersistence {
  trySet(input: {
    readonly taskId: string
    readonly to: TaskStatus
    readonly allowedFrom: readonly TaskStatus[]
    /**
     * Rewrites one terminal status to another (a repair that corrects a settled task). It never brings a task back: that
     * is for a resume, a retried repository preparation or the workgroup room, which write the status themselves. A write
     * from a terminal status to a live one is refused with or without this flag.
     */
    readonly allowTerminal?: boolean
    readonly extra?: TaskRuntimeLifecycleMutation
    readonly executionGeneration?: NodeRunMintGeneration
    readonly executionContext?: TaskExecutionContextRef
    /** RFC-722: the command's ids for the committed event (the adapter hands the input to the write sequence as is). */
    readonly committedEventIdentity?: TaskRuntimeLifecycleEventIdentity
    readonly now: number
    readonly reason: string
  }): Promise<boolean>
}
