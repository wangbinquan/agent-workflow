import type {
  TaskExecutionPermits,
  TaskReviewMutationQueue,
} from '@/modules/task-execution/public/participants'
import type { WorkspacePresenceQueries } from '@/modules/source-control/public/queries'
import type { TerminalWorkspacePrunePolicy } from '@/modules/task-execution/public/types'
import {
  createTaskNodeStatusEventsParticipantInTx,
  createHumanGateNodeRunStateParticipantInTx,
  createTaskDecisionParticipantInTx,
  createHumanGateNodeRunMintParticipantInTx,
  createHumanGateTaskTransitionParticipantInTx,
  createHumanGateNodeRunMintOperations,
  createWorkgroupAssignmentRequeueParticipantInTx,
  createNodeRunWorkspaceRollback,
  createHumanGatePersistenceParticipantInTx,
  createConsumedInputsParticipantInTx,
  createTaskClarifyDirectivePersistence,
  bindTaskSubjectQueries,
  createRunSelectionReader,
  createNodeRunQueries,
  bindTaskGateQueries,
  createNodeOutputQueries,
  nodeRunStatusCondition,
  bindTaskGateOpenCondition,
  bindTaskGateVisibleCondition,
} from '@/modules/task-execution/composition'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import {
  composeTaskCollaborationReads,
  composeHumanGateOpenParticipantFactory,
  createTaskMembershipSeedParticipantInTx,
  taskMembershipSubquery,
} from '@/modules/collaboration/composition'
import { createActiveUserReads } from '@/modules/identity-access/composition/activeUserReads'
import { createRecoveryEventRows } from '@/modules/system-operations/composition/recoveryEventRows'
import {
  composeReviewUpstreamAgents,
  composeCollaborationTaskRolePolicy,
  createWorkflowExecutionQueries,
  workflowNameExpression,
} from '@/modules/resource-catalog/composition'
import { composeHumanGateTaskLockPort } from '@/modules/task-execution/composition'
// RFC-592: collaboration's review gate rollback takes the workspace snapshot rollback through its bindings. RFC-725: from
// the session's workspace git operations (the deployment's; the maintenance worker's refusal), not a local function.
import type { WorkspaceGitOperations } from '@/modules/source-control/public/participants'
import { boundWorkspaceRef } from '@/modules/source-control/public/types'

/** RFC-395 II-b O2: the selected session's owner adapters travel through explicit dependencies. */
export function composeCrossContextClosure(
  db: PersistenceDb,
  executionPermits: TaskExecutionPermits,
  /** RFC-526: the session's workspace presence (the daemon: its deployment's; the maintenance worker: the local one). */
  workspacePresence: WorkspacePresenceQueries,
  /** RFC-534: the session's terminal workspace prune policy (the maintenance worker: the never-prune one). */
  terminalWorkspacePrune: TerminalWorkspacePrunePolicy,
  /** RFC-711: the session's review mutation queue (the daemon: its task-execution package's; the maintenance worker: its own). */
  reviewMutationQueue: TaskReviewMutationQueue,
  /** RFC-725: the session's workspace git operations (the daemon: its deployment's; the maintenance worker: the refusal). */
  workspaceGitOperations: WorkspaceGitOperations,
) {
  const taskRolePolicy = composeCollaborationTaskRolePolicy()
  const taskExecutionParticipants = composeTaskExecutionParticipantBindings(
    executionPermits,
    workspacePresence,
    terminalWorkspacePrune,
    reviewMutationQueue,
    workspaceGitOperations,
  )
  return {
    taskRolePolicy,
    taskExecutionParticipants,
    humanGateOpen: composeHumanGateOpenParticipantFactory(),
    // RFC-649: task membership is composed by its only consumer (the daemon's task routes), with the session's realtime
    // revalidation; the maintenance worker shares this closure and never changes membership.
    collaborationReads: composeTaskCollaborationReads(db, taskExecutionParticipants),
    // RFC-658: identity-access's active-user read and collaboration's member rows, as factory references (each call site
    // binds the handle it holds — the launches their transaction); the daemon's launches and both roots' recovery take them.
    memberAdmission: Object.freeze({
      activeUsers: createActiveUserReads,
      seedMembers: createTaskMembershipSeedParticipantInTx,
    }),
    upstreamAgents: composeReviewUpstreamAgents(db),
    taskLock: composeHumanGateTaskLockPort,
    // RFC-665: system operations' recovery event rows, as a factory reference (task execution binds the handle it holds —
    // its root handle for the audit and the history, the archive's snapshot); both roots' persistence and archive take it.
    recoveryEvents: createRecoveryEventRows,
  }
}

/**
 * Factory references only: participants are constructed at the original call sites. The two exceptions are the
 * application's per-task write coordination instances (the execution permits and, RFC-711, the review mutation queue).
 */
export function composeTaskExecutionParticipantBindings(
  executionPermits: TaskExecutionPermits,
  workspacePresence: WorkspacePresenceQueries,
  terminalWorkspacePrune: TerminalWorkspacePrunePolicy,
  /** RFC-711: the application's review mutation queue (collaboration's review writes and collaborator changes). */
  reviewMutationQueue: TaskReviewMutationQueue,
  /** RFC-725: the session's workspace git operations — collaboration's review gate rolls back through them. */
  workspaceGitOperations: WorkspaceGitOperations,
) {
  return Object.freeze({
    executionPermits,
    // RFC-711: collaboration's review writes and collaborator changes take their task's turn in this queue.
    reviewMutationQueue,
    workspacePresence,
    terminalWorkspacePrune,
    createTaskNodeStatusEventsParticipantInTx,
    createHumanGateNodeRunStateParticipantInTx,
    createTaskDecisionParticipantInTx,
    createHumanGateNodeRunMintParticipantInTx,
    createHumanGateTaskTransitionParticipantInTx,
    createHumanGateNodeRunMintOperations,
    // RFC-677: collaboration's autonomous clarify dismissal requeues the parked workgroup assignments through it.
    createWorkgroupAssignmentRequeueParticipantInTx,
    createNodeRunWorkspaceRollback: (db: PersistenceDb) =>
      createNodeRunWorkspaceRollback(db, workspaceGitOperations),
    // RFC-726: collaboration holds no source-control types (no edge on the target graph); its validated plan's stored
    // reference is decoded at this binding, the one place both sides meet.
    rollbackWorkspaceToSnapshot: (worktreePath: string, snapshot: string) =>
      workspaceGitOperations.rollbackToSnapshot(boundWorkspaceRef(worktreePath), snapshot),
    createHumanGatePersistenceParticipantInTx,
    createConsumedInputsParticipantInTx,
    createTaskClarifyDirectivePersistence,
    // RFC-568: bound with Resource Catalog's workflow read factory (workflow names next to the task subjects).
    createTaskSubjectQueries: bindTaskSubjectQueries(createWorkflowExecutionQueries),
    createRunSelectionReader,
    createNodeRunQueries,
    // RFC-676: the task-gate reads' `visibleTaskIds` and the visible condition compose Collaboration's member task ids
    // subquery (the visibility rule stays task-execution's).
    createTaskGateQueries: bindTaskGateQueries(taskMembershipSubquery),
    createNodeOutputQueries,
    nodeRunStatusCondition,
    // RFC-567: the open condition's "task has a subject name" arm reads Resource Catalog's workflow name fragment.
    taskGateOpenCondition: bindTaskGateOpenCondition(workflowNameExpression),
    taskGateVisibleCondition: bindTaskGateVisibleCondition(taskMembershipSubquery),
  })
}
