import type {
  TaskArchiveCollaborationSectionsPort,
  TaskRecoveryHumanGateFactsPort,
  TaskMembershipFactsPort,
  TaskNodeRunClarifyNavPort,
} from '@/modules/task-execution/composition/required-ports'
import type {
  RecoveryHumanGateFacts,
  TaskMembershipFacts,
  NodeRunClarifyNav,
} from '../ports/taskCollaborationReads'

export function composeTaskArchiveCollaborationSectionsPort(
  source: TaskArchiveCollaborationSectionsPort,
): TaskArchiveCollaborationSectionsPort {
  return {
    load: (tx, taskIds) => source.load(tx, taskIds),
    deleteFeedback: (tx, taskIds) => source.deleteFeedback(tx, taskIds),
  }
}

export function composeTaskRecoveryHumanGateFactsPort(
  source: RecoveryHumanGateFacts,
): TaskRecoveryHumanGateFactsPort {
  return {
    designerParkEntries: (taskId) => source.designerParkEntries(taskId),
    lifecycleClarifyRounds: (taskIds) => source.lifecycleClarifyRounds(taskIds),
    hasOpenClarifyRound: (taskId) => source.hasOpenClarifyRound(taskId),
    lifecycleDocumentVersions: (taskIds) => source.lifecycleDocumentVersions(taskIds),
    lifecycleQuestions: (taskIds) => source.lifecycleQuestions(taskIds),
    hasPendingDocVersion: (taskId) => source.hasPendingDocVersion(taskId),
    committedDecisionTimes: (taskIds) => source.committedDecisionTimes(taskIds),
  }
}

export function composeTaskMembershipFactsPort(
  source: TaskMembershipFacts,
): TaskMembershipFactsPort {
  return {
    hasMembership: (taskId, userId) => source.hasMembership(taskId, userId),
    taskMembers: (taskId) => source.taskMembers(taskId),
  }
}

export function composeTaskNodeRunClarifyNavPort(
  source: NodeRunClarifyNav,
): TaskNodeRunClarifyNavPort {
  return {
    latestRoundStatusByRun: (taskId) => source.latestRoundStatusByRun(taskId),
    // RFC-682: handed through as is (the pending query), so it starts where task-execution's projection starts it.
    reviewDocumentVersions: (taskId) => source.reviewDocumentVersions(taskId),
  }
}

import type { TaskMembershipOperationsPort } from '@/modules/task-execution/composition/required-ports'

export function composeTaskMembershipOperationsPort(
  source: TaskMembershipOperationsPort,
): TaskMembershipOperationsPort {
  return {
    canViewTask: (actor, task) => source.canViewTask(actor, task),
    getTaskMembers: (actor, task) => source.getTaskMembers(actor, task),
    requireTaskOperator: (actor, task) => source.requireTaskOperator(actor, task),
    updateTaskMembers: (actor, task, body) => source.updateTaskMembers(actor, task, body),
    assertCanReplaySourceTask: (actor, sourceTaskId) =>
      source.assertCanReplaySourceTask(actor, sourceTaskId),
  }
}

import { resolveCollaborationTaskAccess } from '@/modules/collaboration/public/queries'
import type { CollaborationCommandContext } from '@/modules/collaboration/public/types'
import type { TaskClarifyDirectiveRouteOperations } from '@/modules/task-execution/composition/required-ports'

/**
 * Bind the selected Collaboration provider once. The HTTP route receives only
 * the closed operations below and never needs its command context or database.
 */
export function composeTaskClarifyDirectiveRouteOperations(
  collaboration: CollaborationCommandContext,
  // RFC-482: bootstrap builds the store over task-execution's directive persistence (participant bindings).
  directives: ClarifyDirectiveStore,
): TaskClarifyDirectiveRouteOperations {
  return Object.freeze({
    async resolveAccess(
      input: Parameters<TaskClarifyDirectiveRouteOperations['resolveAccess']>[0],
    ) {
      const access = await resolveCollaborationTaskAccess(collaboration, input)
      if (access.task === null || !access.visible) return null
      return Object.freeze({
        workflowSnapshot: access.task.workflowSnapshot,
        actorRole: access.actorRole,
      })
    },
    list: async (taskId: string) => await listCollaborationClarifyDirectives(directives, taskId),
    set: async (input: Parameters<TaskClarifyDirectiveRouteOperations['set']>[0]) =>
      await setCollaborationClarifyDirective(directives, input),
  })
}

import type {
  CollaborationRepairPorts,
  TaskClarifyContinuationPort,
  GateWorkspaceRollbackExecutor,
  TaskReviewersPort,
  HumanGateOpenParticipantFactory,
} from '@/modules/task-execution/composition/required-ports'
import type { ClarifyRepairParticipant } from '../ports/clarifyRepairParticipant'
import type { ReviewRepairParticipant } from '../ports/reviewRepairParticipant'
import type { ClarifyContinuationConvergence } from '../ports/clarifyContinuationConvergence'
import { listCollaborationClarifyDirectives } from '../queryEntries'
import type { ClarifyDirectiveStore } from '../ports/clarifyDirectiveStore'
import { setCollaborationClarifyDirective } from '../commandEntries'
import {
  getReviewNodeReviewerConfig,
  replaceReviewNodeReviewers,
} from '../reviewNodeReviewerEntries'
import type { ReviewerAccountReads } from '../ports/reviewerAccountReads'

export function composeCollaborationRepairPorts(
  clarify: ClarifyRepairParticipant,
  review: ReviewRepairParticipant,
): CollaborationRepairPorts {
  return { clarify, review }
}

export function composeTaskGateContinuationSupport(
  rollbackExecutor: GateWorkspaceRollbackExecutor,
  clarifyConvergence: ClarifyContinuationConvergence,
): {
  readonly rollbackExecutor: GateWorkspaceRollbackExecutor
  readonly clarifyConvergence: TaskClarifyContinuationPort
} {
  return { rollbackExecutor, clarifyConvergence }
}

/** RFC-659: `accounts` is identity-access's account reads on the root handle (bootstrap binds it). */
export function composeTaskReviewersPort(
  context: CollaborationCommandContext<'taskExecutionReadModels'>,
  accounts: ReviewerAccountReads,
): TaskReviewersPort {
  return {
    get: (actor, taskId) => getReviewNodeReviewerConfig(context, accounts, { actor, taskId }),
    replace: (actor, taskId, body) =>
      replaceReviewNodeReviewers(context, accounts, { actor, taskId, body }),
  }
}

export function composeHumanGateOpenParticipantFactory(
  factory: HumanGateOpenParticipantFactory,
): HumanGateOpenParticipantFactory {
  return (input) => factory(input)
}
