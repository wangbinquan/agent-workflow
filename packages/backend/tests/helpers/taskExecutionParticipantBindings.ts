import { wsRef } from './workspaceRefs'
import { createFileWorkspacePresenceQueries } from '@/modules/source-control/composition/workspacePresence'
import { testReviewMutationQueue } from './reviewMutationQueue'
import { testExecutionPermits } from './executionPermits'
import type { TaskExecutionParticipantBindings } from '@/modules/collaboration/infrastructure/taskExecutionParticipantBindings'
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
  neverPruneTerminalWorkspaces,
} from '@/modules/task-execution/composition'
import {
  createWorkflowExecutionQueries,
  workflowNameExpression,
} from '@/modules/resource-catalog/infrastructure/executionResourceQueries'
// RFC-676: Collaboration's member task ids subquery, as bootstrap binds the task-gate reads and the visible condition.
import { taskMembershipSubquery } from './taskMembershipFacts'
// RFC-592 / RFC-725: the review gate's workspace rollback and the node-run rollback run on the standalone deployment's
// workspace git operations, as the bootstrap binds them.
import { localWorkspaceGitOperations } from './workspaceGitOperations'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'

export const taskExecutionParticipants: TaskExecutionParticipantBindings = Object.freeze({
  executionPermits: testExecutionPermits,
  // RFC-711: the legacy fixtures' shared review mutation queue (production: the application's).
  reviewMutationQueue: testReviewMutationQueue,
  // RFC-526: the human-gate parks take the session's workspace presence (the local one in these tests).
  workspacePresence: createFileWorkspacePresenceQueries(),
  // RFC-534: and its terminal workspace prune policy (a park never reaches done / canceled).
  terminalWorkspacePrune: neverPruneTerminalWorkspaces,
  createTaskNodeStatusEventsParticipantInTx,
  createHumanGateNodeRunStateParticipantInTx,
  createTaskDecisionParticipantInTx,
  createHumanGateNodeRunMintParticipantInTx,
  createHumanGateTaskTransitionParticipantInTx,
  createHumanGateNodeRunMintOperations,
  // RFC-677: as bootstrap's cross-context closure binds it.
  createWorkgroupAssignmentRequeueParticipantInTx,
  createNodeRunWorkspaceRollback: (db: PersistenceDb) =>
    createNodeRunWorkspaceRollback(db, localWorkspaceGitOperations),
  rollbackWorkspaceToSnapshot: (worktreePath: string, snapshot: string) =>
    localWorkspaceGitOperations.rollbackToSnapshot(wsRef(worktreePath), snapshot),
  createHumanGatePersistenceParticipantInTx,
  createConsumedInputsParticipantInTx,
  createTaskClarifyDirectivePersistence,
  // RFC-568: bound with Resource Catalog's workflow read factory, as bootstrap's cross-context closure does.
  createTaskSubjectQueries: bindTaskSubjectQueries(createWorkflowExecutionQueries),
  createRunSelectionReader,
  createNodeRunQueries,
  // RFC-676: bound with Collaboration's member task ids subquery, as bootstrap's cross-context closure does.
  createTaskGateQueries: bindTaskGateQueries(taskMembershipSubquery),
  createNodeOutputQueries,
  nodeRunStatusCondition,
  // RFC-567: bound with Resource Catalog's workflow name fragment, as bootstrap's cross-context closure does.
  taskGateOpenCondition: bindTaskGateOpenCondition(workflowNameExpression),
  taskGateVisibleCondition: bindTaskGateVisibleCondition(taskMembershipSubquery),
})
