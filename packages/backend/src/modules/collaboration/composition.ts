// RFC-400 — collaboration construction exports for bootstrap.

// RFC-359 W4-B3：实现只有一份；provider 具名导出只做绑定（bootstrap 收敛后一并删）。
export {
  createCollaborationTaskAccessPort,
  createCollaborationTaskAccessPort as createSqliteCollaborationTaskAccessPort,
  createCollaborationTaskAccessPort as createPostgresqlCollaborationTaskAccessPort,
} from './infrastructure/collaborationTaskAccess'
// RFC-674: the member replacement rule tasks and employee cases share (the digital-employee bundle plans case members
// with it).
export { planMembersReplacement } from './domain/membersReplacement'
/** RFC-370: the deployment's review journal content and rollback snapshot
 * selections, passed through the daemon roots unopened. */
export type { ReviewArtifactSelection } from './application/ports/reviewArtifactSelection'
export type { WorkspaceRollbackSnapshotInspector } from './application/prepareWorkspaceRollbackPlan'
import type { WorkspaceRollbackSnapshotInspector } from './application/prepareWorkspaceRollbackPlan'
import { GitWorkspaceRollbackSnapshotInspector } from './infrastructure/gitWorkspaceRollbackSnapshotInspector'
/** RFC-431: the standalone selection checks rollback snapshots in the task's git worktree. */
export function composeLocalWorkspaceRollbackSnapshots(): WorkspaceRollbackSnapshotInspector {
  return new GitWorkspaceRollbackSnapshotInspector()
}
// RFC-388：修复参与者只有中立工厂，两个部署共用。
export { createClarifyRepairParticipant } from './infrastructure/clarifyRepairParticipant'
export { createReviewRepairParticipant } from './infrastructure/reviewRepairParticipant'
// RFC-482: bootstrap composes the route context's clarify-directive store from task-execution's directive persistence.
export { createClarifyDirectiveStore } from './infrastructure/clarifyDirectiveStore'
// RFC-697 (RFC-294 S20, collaboration): bootstrap builds the application's follow-up registry once (the task bundle) and
// hands it to the decision command, the continuation support and the route operations.
export { createClarifyFollowupActivity } from './infrastructure/clarifyFollowupActivity'
// RFC-359 W7：运行期机制合一后只剩一个工厂（`infrastructure/collaborationRuntimeMechanics.ts`）。
export { createCollaborationRuntimeMechanics } from './infrastructure/collaborationRuntimeMechanics'
// RFC-359 W9：已提交事件的 WS 投影合一后只剩一个工厂
// （`infrastructure/collaborationCommittedEventWsProjector.ts`）。
export {
  createCollaborationWsProjector,
  createCollaborationCommittedEventProjection,
} from './infrastructure/collaborationCommittedEventWsProjector'
// RFC-693: the sweep's use case is application's; the binding factory stays (its two provider aliases had no user).
export { createHumanGateTerminalSweepCommand } from './infrastructure/humanGateTerminalSweep'
export { createCollaborationClarifyDraftEventPublisher } from './infrastructure/collaborationClarifyDraftEventPublisher'
// RFC-359 W7：路由持久化面合一后只剩一个工厂（`infrastructure/collaborationRouteOperations.ts`）。
export {
  createCollaborationRouteOperations,
  type CreateCollaborationRouteOperationsInput,
} from './infrastructure/collaborationRouteOperations'
export { createCollaborationCommandContext } from './infrastructure/collaborationCommandContext'
export {
  composeWorkgroupTaskRoomClarifyParticipantFactory,
  type WorkgroupTaskRoomClarifyParticipantFactory,
} from './composition/workgroupTaskRoomClarify'

// 这里只导出装配工厂；domain / application 函数由消费者直接引用定义模块。
export { createCommittedHumanInputQueries } from './infrastructure/committedHumanInputQueries'

export { createClarifyAnswerQueries } from './infrastructure/clarifyAnswerQueries'
// RFC-657: the review and feedback sources memory distills.
export {
  createArchivedReviewQueries,
  createReviewFeedbackSourceQueries,
} from './infrastructure/reviewFeedbackSourceQueries'
// RFC-657: the task membership probe integration's webhook delivery detail takes (bootstrap binds it).
export { createTaskMembershipProbe } from './infrastructure/taskMembershipProbe'
// RFC-676: the membership facts task-execution's read models compose — the member task ids subquery (same statement), the
// member rows of tasks and the single membership check; bootstrap hands them to the read model factories.
export {
  readTaskMemberships,
  taskMembershipSubquery,
} from './infrastructure/taskMembershipSubquery'
export { hasMembership } from './infrastructure/taskMembershipStore'
export { schemaContribution } from './composition/schema'

import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import {
  composeTaskArchiveCollaborationSectionsPort,
  composeTaskRecoveryHumanGateFactsPort,
  composeTaskMembershipFactsPort,
  composeTaskNodeRunClarifyNavPort,
} from './application/adapters/task-execution-adapter'
import {
  createTaskArchiveCollaborationSectionReader,
  createTaskRecoveryHumanGateFacts,
  createTaskMembershipFacts,
  createTaskNodeRunClarifyNav,
} from './infrastructure/taskCollaborationReads'

/** RFC-654: the human-gate facts alone (the idle-timeout reaper's binding reads only them). */
export function composeTaskRecoveryHumanGateFacts(db: PersistenceDb) {
  return composeTaskRecoveryHumanGateFactsPort(createTaskRecoveryHumanGateFacts(db))
}

export function composeTaskCollaborationReads(
  db: PersistenceDb,
  taskExecutionParticipants: TaskExecutionParticipantBindings,
) {
  return {
    archive: composeTaskArchiveCollaborationSectionsPort(
      createTaskArchiveCollaborationSectionReader(taskExecutionParticipants),
    ),
    recovery: composeTaskRecoveryHumanGateFacts(db),
    members: composeTaskMembershipFactsPort(createTaskMembershipFacts(db)),
    clarifyNav: composeTaskNodeRunClarifyNavPort(
      createTaskNodeRunClarifyNav(db, taskExecutionParticipants),
    ),
  }
}

import type { CollaborationTaskRolePolicy } from './application/ports/collaborationTaskRolePolicy'
import type { ReviewerAccountReads } from './application/ports/reviewerAccountReads'
import type { TaskMembershipRealtimeRevalidation } from './application/ports/taskMembershipRealtime'
import { composeTaskMembershipOperationsPort } from './application/adapters/task-execution-adapter'
import {
  canViewTask,
  getTaskMembers,
  requireTaskOperator,
  updateTaskMembers,
  assertCanReplaySourceTask,
  type TaskMembershipDependencies,
} from './application/taskMembership'
import { createTaskMembershipStore } from './infrastructure/taskMembershipStore'
import { createTaskReviewMutationLock } from './infrastructure/reviewMutationLock'

/**
 * RFC-719 (RFC-294 S21) — the WebSocket revalidation a committed membership change triggers; bootstrap binds
 * `TaskMembershipRealtimeRevalidation.membersChanged` to the connections' awaited pass with it. Live connections are
 * re-resolved under the label `task-members-changed` and their channel gates re-run; nobody is sent a control frame (the
 * task list hears the change through `announceMembersChanged`). A plain structural value: this module takes nothing
 * from `platform/websocket` (RFC-649 ②).
 */
export const TASK_MEMBERS_REVALIDATION = Object.freeze({ reason: 'task-members-changed' })

export function composeTaskMembershipOperations(
  db: PersistenceDb,
  policy: CollaborationTaskRolePolicy,
  taskExecutionParticipants: TaskExecutionParticipantBindings,
  /**
   * RFC-649: awaited after a committed membership change; RFC-671: then announces it on the task list (the composition
   * root binds both to the application's connections and tasks-list topic).
   */
  realtime: TaskMembershipRealtimeRevalidation,
  /** RFC-674: identity-access's account reads on the root handle (bootstrap binds them, as for the reviewer configuration). */
  accounts: ReviewerAccountReads,
) {
  const membership: TaskMembershipDependencies = Object.freeze({
    store: createTaskMembershipStore(db, taskExecutionParticipants),
    accounts,
    policy,
    realtime,
    // RFC-711: the application's review mutation queue, from the participant bindings.
    lock: createTaskReviewMutationLock(taskExecutionParticipants.reviewMutationQueue),
  })
  return composeTaskMembershipOperationsPort({
    canViewTask: (actor, task) => canViewTask(membership, actor, task),
    getTaskMembers: (actor, task) => getTaskMembers(membership, actor, task),
    requireTaskOperator: (actor, task) => requireTaskOperator(membership, actor, task),
    updateTaskMembers: (actor, task, body) => updateTaskMembers(membership, actor, task, body),
    assertCanReplaySourceTask: (actor, sourceTaskId) =>
      assertCanReplaySourceTask(membership, actor, sourceTaskId),
  })
}

export { composeTaskClarifyDirectiveRouteOperations } from './application/adapters/task-execution-adapter'

import {
  composeCollaborationRepairPorts as bindCollaborationRepairPorts,
  composeTaskGateContinuationSupport,
  composeHumanGateOpenParticipantFactory as bindHumanGateOpenParticipantFactory,
} from './application/adapters/task-execution-adapter'
import { createClarifyRepairParticipant } from './infrastructure/clarifyRepairParticipant'
import { createReviewRepairParticipant } from './infrastructure/reviewRepairParticipant'
import type { TaskExecutionParticipantBindings } from './infrastructure/taskExecutionParticipantBindings'
import { GateWorkspaceRollbackExecutorAdapter } from './infrastructure/gateWorkspaceRollbackExecutor'
import { DatabaseHumanGateOperationPersistence } from './infrastructure/humanGateOperationPersistence'
import { createHumanGateOpenParticipantScope } from './infrastructure/humanGateOpenFactory'
import { createClarifyContinuationConvergence } from './infrastructure/clarifyContinuationConvergence'
import { databaseSessionFor } from '@/platform/persistence/databaseTransaction'
import type { HistoryRestrictionPort } from '@/platform/contracts/historyRestriction'
import type { HumanGateTaskLockPort } from './composition/required-ports'

export function composeCollaborationRepairPorts(
  db: PersistenceDb,
  taskExecutionParticipants: TaskExecutionParticipantBindings,
) {
  return bindCollaborationRepairPorts(
    createClarifyRepairParticipant(db),
    createReviewRepairParticipant(db, taskExecutionParticipants),
  )
}

export function composeGateContinuationSupport(
  input: Parameters<typeof createClarifyContinuationConvergence>[0] & {
    readonly taskLock: HumanGateTaskLockPort
    readonly historyRestrictions: HistoryRestrictionPort
  },
) {
  const operations = new DatabaseHumanGateOperationPersistence(
    databaseSessionFor(input.db),
    input.taskLock,
    { historyRestrictions: input.historyRestrictions },
  )
  const clarifyConvergence = createClarifyContinuationConvergence(input)
  return composeTaskGateContinuationSupport(
    new GateWorkspaceRollbackExecutorAdapter(
      operations,
      input.taskExecutionParticipants.executionPermits,
      input.taskExecutionParticipants.rollbackWorkspaceToSnapshot,
    ),
    clarifyConvergence,
  )
}

export { composeTaskReviewersPort } from './application/adapters/task-execution-adapter'
// RFC-481: bootstrap composes Task Execution's deletion with collaboration's in-transaction half (was public/participants).
export { createTaskDeletionCollaborationParticipantInTx } from './infrastructure/taskDeletionParticipant'
// RFC-658: the member rows Task Execution's launches and workgroup task room write, per transaction (bootstrap binds it).
export { createTaskMembershipSeedParticipantInTx } from './infrastructure/taskMembershipSeedParticipant'

export function composeHumanGateOpenParticipantFactory() {
  return bindHumanGateOpenParticipantFactory(createHumanGateOpenParticipantScope)
}

// RFC-579: the review, clarify, task-question and clarify-directive HTTP bindings live in this module's inbound layer;
// server.ts mounts them through here.
export { mountClarifyRoutes } from './inbound/http/clarifyRoutes'
export { mountReviewRoutes } from './inbound/http/reviewRoutes'
export { mountTaskClarifyDirectiveRoutes } from './inbound/http/taskClarifyDirectiveRoutes'
// RFC-587: the task feedback binding (its commands and queries are Collaboration's).
export { mountTaskFeedbackRoutes } from './inbound/http/taskFeedbackRoutes'
export { mountTaskQuestionRoutes } from './inbound/http/taskQuestionRoutes'
