import type { TaskExecutionParticipantBindings } from '../infrastructure/taskExecutionParticipantBindings'
import type { ApplicationWork } from '@/platform/contracts/applicationWork'
import type { CollaborationTaskRolePolicy } from '../application/ports/collaborationTaskRolePolicy'
import type { HistoryRestrictionPort } from '@/platform/contracts/historyRestriction'
import type { HumanGateTaskLockPort } from './required-ports'
import { requireCommittedReviewArtifactReader } from '../application/commandContext'
import { createClarifyFollowupOperations } from '../application/clarifyFollowup'
import { createClarifyFollowupStore } from '../infrastructure/clarifyFollowupStore'
import type {
  ClarifyFollowupActivity,
  ClarifyFollowupGenerator,
} from '../application/ports/clarifyFollowup'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import type {
  CollaborationRouteOperations,
  CollaborationRoutePersistenceOperations,
} from '../application/ports/collaborationRouteOperations'
import {
  createClarifyFollowupEvents,
  createCollaborationClarifyDraftEventPublisher,
} from '../infrastructure/collaborationClarifyDraftEventPublisher'
import { createCollaborationRouteOperations } from '../infrastructure/collaborationRouteOperations'
import { resolveCollaborationTaskAccess } from '../public/queries'
import {
  dispatchTaskQuestions,
  submitClarifyDecision,
  submitReviewDecision,
} from '../application/commandEntries'
import {
  collaborationQuestionTaskId,
  resolveCollaborationClarifyTaskAccess,
  resolveCollaborationNodeRunTaskAccess,
  visibleCollaborationTaskIds,
} from '../application/queryEntries'
import {
  filterReviewSummariesForActor,
  resolveReviewAccess,
} from '../application/reviewNodeReviewerEntries'
import type { CollaborationRouteContext } from '../public/types'
import type { TaskWsMessage } from '@agent-workflow/shared'
import type { RealtimeTopicFamily } from '@/platform/websocket/broadcaster'

function bindCollaborationRouteContext(
  context: CollaborationRouteContext,
  persistence: CollaborationRoutePersistenceOperations,
): CollaborationRouteOperations {
  const access: CollaborationRouteOperations['access'] = Object.freeze({
    resolveTask: async (input) => await resolveCollaborationTaskAccess(context, input),
    resolveNodeRunTask: async (input) =>
      await resolveCollaborationNodeRunTaskAccess(context, input),
    resolveClarifyTask: async (input) =>
      await resolveCollaborationClarifyTaskAccess(context, input),
    visibleTaskIds: async (input) => await visibleCollaborationTaskIds(context, input),
    questionTaskId: async (entryId) => await collaborationQuestionTaskId(context, entryId),
    resolveReview: async (input) => await resolveReviewAccess(context, input),
    filterReviewSummaries: async (input) => await filterReviewSummariesForActor(context, input),
  })
  const reviews: CollaborationRouteOperations['reviews'] = Object.freeze({
    ...persistence.reviews,
    submitDecision: async (input) => await submitReviewDecision(context, input),
  })
  const questions: CollaborationRouteOperations['questions'] = Object.freeze({
    ...persistence.questions,
    dispatch: async (input) => await dispatchTaskQuestions(context, input),
  })
  const clarify: CollaborationRouteOperations['clarify'] = Object.freeze({
    ...persistence.clarify,
    submitDecision: async (input) => await submitClarifyDecision(context, input),
  })
  return Object.freeze({ access, reviews, questions, clarify })
}

// RFC-359 W7：路由持久化面已合一（`infrastructure/collaborationRouteOperations.ts`），两个
// 装配入口只是名字不同的同一条线；名字暂留，等 bootstrap 侧的 provider 命名一并收敛。
export function composeCollaborationRouteOperations(input: {
  readonly taskExecutionParticipants: TaskExecutionParticipantBindings
  readonly taskRolePolicy: CollaborationTaskRolePolicy
  readonly historyRestrictions: HistoryRestrictionPort
  readonly taskLock: HumanGateTaskLockPort
  readonly db: PersistenceDb
  readonly context: CollaborationRouteContext
  readonly followupGenerator?: ClarifyFollowupGenerator
  /**
   * RFC-697: the application's follow-up registry (bootstrap's task bundle builds it once) — the follow-up operations
   * register their generations in it and the route seal refuses while one runs.
   */
  readonly clarifyFollowups: ClarifyFollowupActivity
  /** RFC-669: the application's task topic — draft and follow-up frames go there. */
  readonly realtime: RealtimeTopicFamily<TaskWsMessage>
  /** RFC-713: the application's work admission — every follow-up generation runs as its abortable work. */
  readonly work: ApplicationWork
}): CollaborationRouteOperations {
  const events = createCollaborationClarifyDraftEventPublisher(input.realtime)
  const persistence = createCollaborationRouteOperations({
    taskExecutionParticipants: input.taskExecutionParticipants,
    taskRolePolicy: input.taskRolePolicy,
    historyRestrictions: input.historyRestrictions,
    db: input.db,
    taskLock: input.taskLock,
    clarifyDraftEvents: events,
    clarifyFollowups: input.clarifyFollowups,
    // Resolved at read time: the committed review content belongs to the
    // composed command context, which a route surface may be built before.
    reviewReader: {
      read: (finalPath) => requireCommittedReviewArtifactReader(input.context).read(finalPath),
    },
  })
  const followup =
    input.followupGenerator &&
    createClarifyFollowupOperations(
      createClarifyFollowupStore(input.db, input.taskExecutionParticipants, events),
      input.followupGenerator,
      input.clarifyFollowups,
      { work: input.work, events: createClarifyFollowupEvents(input.realtime) },
    )
  return bindCollaborationRouteContext(input.context, {
    ...persistence,
    clarify: {
      ...persistence.clarify,
      ...(followup
        ? {
            followup,
            // RFC-372 O8: the round detail is where viewers read the generation state.
            detail: async (intermediaryNodeRunId: string) => {
              const round = await persistence.clarify.detail(intermediaryNodeRunId)
              const status = followup.status(intermediaryNodeRunId)
              return status ? { ...round, followup: status } : round
            },
          }
        : {}),
    },
  })
}
