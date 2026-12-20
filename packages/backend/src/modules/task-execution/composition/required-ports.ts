import type { WorkspaceRef } from '@/modules/source-control/public/types'
import type { TaskExecutionFailureClass } from '../application/ports/digitalEmployeeExecutionCore'
/**
 * Consumer-owned workspace contract for one Digital Employee Reaction.
 * The implementation may live in source-control or an employee type package;
 * TaskExecution only receives a path-bound, already materialized scene.
 */
export interface DigitalEmployeeWorkspacePort {
  prepare(input: { readonly planJson: string; readonly attemptJson: string }): Promise<
    | { readonly kind: 'scratch' }
    | {
        readonly kind: 'repository'
        readonly workspacePath: WorkspaceRef
        readonly baselineSha: string
        readonly platformInputPaths: readonly string[]
        /** Optional business facts discovered while materializing the scene. */
        readonly contractProjectionJson?: string
        /** Scene material directions do not alter the tool's frozen business input schema. */
        readonly materialInstructions?: string
      }
  >
  validate(input: {
    readonly roundRef: string
    readonly taskStatus: string
    readonly outputJson: string | null
  }): Promise<
    | { readonly ok: true }
    | {
        readonly ok: false
        /** RFC-317 T31（DE-03）—— 由校验方直接给出，不再让消费方嗅 errorCode 前缀。 */
        readonly errorClass: TaskExecutionFailureClass
        readonly errorCode: string
        readonly errorDetail: string
      }
  >
}

import type { ClarifyRoundStatus, DocVersionDecision } from '@agent-workflow/shared'
import type { TaskArchiveCollaborationSectionsPort } from '../application/ports/taskArchiveSections'

export type { TaskArchiveCollaborationSectionsPort }
/** RFC-665: system operations' recovery event rows — bootstrap binds `createRecoveryEventRows`. */
export type {
  TaskRecoveryEventRows,
  TaskRecoveryEventRowsFactory,
} from '../application/ports/taskRecoveryEvents'

/**
 * Human-gate facts (clarify rounds, questions, review documents, gate operations) that task-execution's recovery and
 * lifecycle maintenance read. Collaboration owns those tables and implements this port (RFC-654 added the lifecycle
 * snapshot reads, the pending-document probe and the idle-timeout reaper's committed decisions).
 */
export interface TaskRecoveryHumanGateFactsPort {
  designerParkEntries(taskId: string): Promise<
    readonly {
      readonly dispatchedAt: number | null
      readonly triggerRunId: string | null
      readonly defaultTargetNodeId: string | null
      readonly overrideTargetNodeId: string | null
    }[]
  >
  lifecycleClarifyRounds(taskIds: readonly string[]): Promise<
    readonly {
      readonly taskId: string
      readonly id: string
      readonly kind: string
      readonly status: string
      readonly directive: string | null
      readonly clarifyNodeRunId: string
      readonly clarifyNodeId: string
    }[]
  >
  hasOpenClarifyRound(taskId: string): Promise<boolean>
  /** RFC-654: the review document versions the lifecycle invariant snapshot reads, per task. */
  lifecycleDocumentVersions(taskIds: readonly string[]): Promise<
    readonly {
      readonly taskId: string
      readonly id: string
      readonly reviewNodeRunId: string
      readonly reviewNodeId: string
      readonly versionIndex: number
      readonly decision: string
    }[]
  >
  /** RFC-654: the clarify questions the lifecycle invariant snapshot reads, per task. */
  lifecycleQuestions(taskIds: readonly string[]): Promise<
    readonly {
      readonly taskId: string
      readonly originNodeRunId: string
      readonly sourceKind: string
      readonly roleKind: string
      readonly confirmation: string
      readonly dispatchedAt: number | null
      readonly triggerRunId: string | null
      readonly defaultTargetNodeId: string | null
      readonly overrideTargetNodeId: string | null
    }[]
  >
  /** RFC-654: whether the task has a review document still awaiting a decision. */
  hasPendingDocVersion(taskId: string): Promise<boolean>
  /** RFC-654: committed `decide` gate operations of the tasks — the idle-timeout reaper's human activity. */
  committedDecisionTimes(
    taskIds: readonly string[],
  ): Promise<readonly { readonly taskId: string; readonly committedAt: number | null }[]>
}

/**
 * RFC-654: a task's membership rows, which collaboration owns. The drive snapshot carries the members (a child task
 * inherits them, so there is no empty fallback) and the port-artifact read probes one user's membership.
 */
export interface TaskMembershipFactsPort {
  /** Whether the user has any membership row on the task. */
  hasMembership(taskId: string, userId: string): Promise<boolean>
  /** The task's membership rows, in the order the database returns them. */
  taskMembers(
    taskId: string,
  ): Promise<readonly { readonly userId: string; readonly role: string }[]>
}

/**
 * RFC-654: the collaboration read ports task-execution's persistence needs, as one record. It has the shape of the
 * record collaboration composes (`composeTaskCollaborationReads`), so bootstrap and tests hand that record over whole
 * and a later port joins it without touching the construction sites. Each consumer takes only its own port.
 */
export interface TaskCollaborationReadPorts {
  readonly recovery: TaskRecoveryHumanGateFactsPort
  readonly members: TaskMembershipFactsPort
}

/**
 * RFC-682: one review document version as the node-run projection reads it (the nine columns of HEAD 48971783's
 * `doc_versions` read in `infrastructure/taskRouteOperations.ts`): it feeds the review round timing, the current round
 * selection and the human-conclusion check.
 */
export interface TaskNodeRunReviewDocumentVersion {
  readonly reviewNodeRunId: string
  readonly createdAt: number
  readonly versionIndex: number
  readonly decision: DocVersionDecision
  readonly decidedAt: number | null
  readonly decidedBy: string | null
  readonly itemIndex: number | null
  readonly roundGeneration: number | null
  readonly reviewIteration: number
}

export interface TaskNodeRunClarifyNavPort {
  latestRoundStatusByRun(taskId: string): Promise<ReadonlyMap<string, ClarifyRoundStatus>>
  /**
   * RFC-682: the task's review document versions (collaboration owns `doc_versions`). Not async: it hands back the
   * pending query, so the node-run projection's reads start in HEAD's order (history, clarify statuses, versions).
   */
  reviewDocumentVersions(taskId: string): PromiseLike<readonly TaskNodeRunReviewDocumentVersion[]>
}

export type { TaskMembershipOperationsPort } from '../application/ports/taskMembershipOperations'

export type { TaskMemorySnapshotPort } from '../application/ports/taskMemorySnapshots'

export type {
  CollaborationRepairPorts,
  TaskClarifyRepairPort,
  TaskReviewRepairPort,
} from '../application/ports/collaborationRepair'
export type { TaskClarifyContinuationPort } from '../application/ports/gateContinuationSupport'
export type { GateWorkspaceRollbackExecutor } from '../application/ports/gateWorkspaceRollback'
export type { TaskReviewersPort } from '../application/ports/taskReviewers'
export type { TaskClarifyDirectiveRouteOperations } from '../application/ports/taskClarifyDirectiveRoutes'
export type {
  HumanGateOpenParticipantFactory,
  HumanGateOpenParticipantScope,
  HumanGateOpenParticipantInTx,
} from '../application/ports/humanGateOpenFactory'

// RFC-725: `RepositoryPreparationLookup` (the mirror path the stale-preparation reclaim read) left with the reclaim for
// source-control's preparation binding.

// RFC-557: Resource Catalog implements the workgroup launch resource port; its designated task-execution adapter takes
// this port type-only.
export type { WorkgroupRouteLaunchResources } from '../application/ports/taskRouteLaunch'
