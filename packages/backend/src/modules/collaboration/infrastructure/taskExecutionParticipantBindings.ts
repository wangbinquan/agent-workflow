import type {
  TaskExecutionPermits,
  TaskReviewMutationQueue,
} from '@/modules/task-execution/public/participants'
import type { TaskExecutionContextRef } from '@/modules/task-execution/public/commands'
import type { ContentStore } from '@/platform/content/contentStore'
import type { HistoryRestrictionPort } from '@/platform/contracts/historyRestriction'
import type { createHumanGateOpenParticipantScope } from './humanGateOpenFactory'
import type { PersistenceDb, PersistenceTx } from '@/platform/persistence/persistenceDb'
import type { NodeRunStatus } from '@agent-workflow/shared'
import type { AnyColumn, SQL } from 'drizzle-orm'
import type { NodeRunWorkspaceRollbackPort } from '../application/ports/nodeRunWorkspaceRollback'
import type {
  ConsumedInputsParticipantInTx,
  HumanGatePersistenceParticipantInTx,
  TaskClarifyDirectivePersistence,
  TaskNodeStatusEventsParticipantInTx,
  HumanGateNodeRunStateParticipantInTx,
  TaskDecisionParticipantInTx,
  HumanGateNodeRunMintParticipantInTx,
  HumanGateTaskTransitionParticipantInTx,
  HumanGateNodeRunMintOperations,
  WorkgroupAssignmentRequeueParticipantInTx,
} from '@/modules/task-execution/public/participants'
import type {
  PreparedHumanGateRef,
  TaskGateQueries,
  TaskNodeOutputReads,
  TaskNodeRunReads,
  TaskRunSelectionReads,
  TaskSubjectQueries,
} from '@/modules/task-execution/public/types'

/**
 * Assembly input: bootstrap passes owner factory references, never prebuilt participants — besides the application's
 * per-task write coordination, which is an instance by nature: the execution permits and (RFC-711) the review mutation
 * queue, each built once per application by the task-execution package and handed over here.
 */
export interface TaskExecutionParticipantBindings {
  readonly executionPermits: TaskExecutionPermits
  /**
   * RFC-711 (RFC-294 S20): the application's review mutation queue — the per-task FIFO review writes, collaborator
   * changes and task cancellation share (`infrastructure/reviewMutationLock.ts` enters it).
   */
  readonly reviewMutationQueue: TaskReviewMutationQueue
  /** The owner fence of one task write: explicit context > ambient context > nobody owns it. */
  readonly fenceTaskWrite: (
    tx: PersistenceTx,
    input: Readonly<{ taskId: string; context?: TaskExecutionContextRef; now?: number }>,
  ) => Promise<void>
  /** Park a prepared human gate; the terminal workspace prune policy is bound by the assembly. */
  readonly parkPreparedHumanGate: (
    input: Readonly<{
      db: PersistenceDb
      humanGateOpen: typeof createHumanGateOpenParticipantScope
      historyRestrictions: HistoryRestrictionPort
      content?: ContentStore
      prepared: PreparedHumanGateRef
      executionContext?: TaskExecutionContextRef
      now?: number
    }>,
  ) => Promise<unknown>
  readonly createTaskNodeStatusEventsParticipantInTx: (
    tx: PersistenceTx,
  ) => TaskNodeStatusEventsParticipantInTx
  readonly createHumanGateNodeRunStateParticipantInTx: (
    tx: PersistenceTx,
  ) => HumanGateNodeRunStateParticipantInTx
  readonly createTaskDecisionParticipantInTx: (tx: PersistenceTx) => TaskDecisionParticipantInTx
  readonly createHumanGateNodeRunMintParticipantInTx: (
    tx: PersistenceTx,
  ) => HumanGateNodeRunMintParticipantInTx
  readonly createHumanGateTaskTransitionParticipantInTx: (
    tx: PersistenceTx,
  ) => HumanGateTaskTransitionParticipantInTx
  readonly createHumanGateNodeRunMintOperations: (
    db: PersistenceDb,
  ) => HumanGateNodeRunMintOperations
  /**
   * RFC-677: the autonomous clarify dismissal requeues the workgroup assignments each dismissed park held through
   * task-execution (the owner of `workgroup_assignments`), in the dismissal's own transaction.
   */
  readonly createWorkgroupAssignmentRequeueParticipantInTx: (
    tx: PersistenceTx,
  ) => WorkgroupAssignmentRequeueParticipantInTx
  /** RFC-477: node-run workspace rollback (review rerun planning, clarify self-rollback). */
  readonly createNodeRunWorkspaceRollback: (db: PersistenceDb) => NodeRunWorkspaceRollbackPort
  /**
   * RFC-592: roll one task worktree back to a node-run snapshot — the review gate's workspace rollback executor runs it
   * for each validated target. Same shape as the node rollback above: the assembly root passes the git implementation,
   * so collaboration names no git module.
   */
  readonly rollbackWorkspaceToSnapshot: (worktreePath: string, snapshot: string) => Promise<void>
  // RFC-482: the remaining task-execution participants and small reads collaboration uses. Each call site still passes
  // the handle it holds (a transaction stays a transaction), so these are factory references, not prebuilt instances.
  readonly createHumanGatePersistenceParticipantInTx: (
    tx: PersistenceTx,
  ) => HumanGatePersistenceParticipantInTx
  readonly createConsumedInputsParticipantInTx: () => ConsumedInputsParticipantInTx<PersistenceTx>
  readonly createTaskClarifyDirectivePersistence: (
    db: PersistenceDb,
  ) => TaskClarifyDirectivePersistence
  readonly createTaskSubjectQueries: (db: PersistenceDb) => TaskSubjectQueries
  readonly createRunSelectionReader: (db: PersistenceDb) => TaskRunSelectionReads
  // RFC-485: the row-shape reads (node runs, node outputs, task gate contexts), typed with the closed reads task-execution
  // offers. Same rule: each call site passes the handle it holds.
  readonly createNodeRunQueries: (db: PersistenceDb) => TaskNodeRunReads
  readonly createTaskGateQueries: (db: PersistenceDb) => TaskGateQueries
  readonly createNodeOutputQueries: (db: PersistenceDb) => TaskNodeOutputReads
  // RFC-483: the task scope conditions the human-gate badge read model composes into its single-statement counts
  // (RFC-359 AC-11). Task-execution implements them (the visibility condition is the one its `visibleTaskIds` uses); the
  // badge read model owns the joint projection (RFC-294 design §3.3), so neither side references the other's tables.
  // RFC-676: the visibility condition and the task-gate reads' `visibleTaskIds` compose collaboration's member task ids
  // subquery — bootstrap binds them with it (`bindTaskGateVisibleCondition`, `bindTaskGateQueries`); the acting member
  // check (`canActOnTask` before) is collaboration's own `hasActingMembership`.
  readonly nodeRunStatusCondition: (
    db: PersistenceDb,
    runId: AnyColumn,
    status: NodeRunStatus,
  ) => SQL
  readonly taskGateOpenCondition: (
    db: PersistenceDb,
    taskId: AnyColumn | SQL,
    includeMissing?: boolean,
    requireSubjectName?: boolean,
  ) => SQL
  readonly taskGateVisibleCondition: (
    db: PersistenceDb,
    taskId: AnyColumn | SQL,
    viewer: { readonly userId: string; readonly canReadAllTasks: boolean },
  ) => SQL
}

/**
 * RFC-485: the slice of the bindings the read-only clarify-history projection needs. The full bindings satisfy it; memory's
 * assembly, which runs before task-execution's permits exist, supplies just these two query factories.
 */
export type TaskNodeRunQueryBinding = Pick<
  TaskExecutionParticipantBindings,
  'createNodeRunQueries' | 'createTaskGateQueries'
>

/** RFC-483: the slice the human-gate badge read model needs (the two badge counts' task scope conditions). */
export type HumanGateBadgeTaskScope = Pick<
  TaskExecutionParticipantBindings,
  'nodeRunStatusCondition' | 'taskGateOpenCondition' | 'taskGateVisibleCondition'
>
