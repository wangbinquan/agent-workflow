import { readDispositionArchives } from '@/platform/persistence/schema/history/dispositionArchive'
import type { TaskExecutionParticipantBindings } from './taskExecutionParticipantBindings'
import { readClarifyHistory } from './clarifyHistoryProjection'
import type { TaskArchiveCollaborationSectionReader } from '../application/ports/taskArchiveSections'
import { createTaskDeletionCollaborationParticipantInTx } from './taskDeletionParticipant'
import { and, eq, inArray, isNotNull, ne } from 'drizzle-orm'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { first } from '@/platform/persistence/queryHelpers'
import { chunkedAll } from '@/platform/persistence/sqlChunk'
import { hasMembership } from './taskMembershipStore'
import type {
  RecoveryHumanGateFacts,
  TaskMembershipFacts,
  NodeRunClarifyNav,
} from '../application/ports/taskCollaborationReads'

/** RFC-654: membership reads for task-execution, moved verbatim from its drive snapshot and port-artifact probe. */
export function createTaskMembershipFacts(db: PersistenceDb): TaskMembershipFacts {
  return {
    hasMembership(taskId, userId) {
      return hasMembership(db, taskId, userId)
    },
    async taskMembers(taskId) {
      const { taskCollaborators } = tablesOf(db)
      return db
        .select({ userId: taskCollaborators.userId, role: taskCollaborators.role })
        .from(taskCollaborators)
        .where(eq(taskCollaborators.taskId, taskId))
    },
  }
}

export function createTaskRecoveryHumanGateFacts(db: PersistenceDb): RecoveryHumanGateFacts {
  return {
    async designerParkEntries(taskId) {
      const { taskQuestions } = tablesOf(db)
      const { clarifyRounds } = tablesOf(db)
      const projection = {
        dispatchedAt: taskQuestions.dispatchedAt,
        triggerRunId: taskQuestions.triggerRunId,
        defaultTargetNodeId: taskQuestions.defaultTargetNodeId,
        overrideTargetNodeId: taskQuestions.overrideTargetNodeId,
      }
      const clarifyDesigner = await db
        .select(projection)
        .from(taskQuestions)
        .innerJoin(
          clarifyRounds,
          eq(taskQuestions.originNodeRunId, clarifyRounds.intermediaryNodeRunId),
        )
        .where(
          and(
            eq(taskQuestions.taskId, taskId),
            eq(taskQuestions.roleKind, 'designer'),
            ne(taskQuestions.confirmation, 'confirmed'),
            eq(clarifyRounds.status, 'answered'),
            eq(clarifyRounds.directive, 'continue'),
          ),
        )
      const manualDesigner = await db
        .select(projection)
        .from(taskQuestions)
        .where(
          and(
            eq(taskQuestions.taskId, taskId),
            eq(taskQuestions.roleKind, 'designer'),
            eq(taskQuestions.sourceKind, 'manual'),
            ne(taskQuestions.confirmation, 'confirmed'),
          ),
        )
      return [...clarifyDesigner, ...manualDesigner]
    },
    async lifecycleClarifyRounds(taskIds) {
      if (taskIds.length === 0) return []
      const { clarifyRounds } = tablesOf(db)
      return db
        .select({
          taskId: clarifyRounds.taskId,
          id: clarifyRounds.id,
          kind: clarifyRounds.kind,
          status: clarifyRounds.status,
          directive: clarifyRounds.directive,
          clarifyNodeRunId: clarifyRounds.intermediaryNodeRunId,
          clarifyNodeId: clarifyRounds.intermediaryNodeId,
        })
        .from(clarifyRounds)
        .where(inArray(clarifyRounds.taskId, [...taskIds]))
    },
    async hasOpenClarifyRound(taskId) {
      const { clarifyRounds } = tablesOf(db)
      return (
        (await first(
          db
            .select({ id: clarifyRounds.id })
            .from(clarifyRounds)
            .where(
              and(eq(clarifyRounds.taskId, taskId), eq(clarifyRounds.status, 'awaiting_human')),
            )
            .limit(1),
        )) !== undefined
      )
    },
    // RFC-654: the two lifecycle-snapshot reads and the pending-document probe, moved verbatim from task-execution's
    // recovery operations (they read these collaboration tables directly).
    async lifecycleDocumentVersions(taskIds) {
      const { docVersions } = tablesOf(db)
      return db
        .select({
          taskId: docVersions.taskId,
          id: docVersions.id,
          reviewNodeRunId: docVersions.reviewNodeRunId,
          reviewNodeId: docVersions.reviewNodeId,
          versionIndex: docVersions.versionIndex,
          decision: docVersions.decision,
        })
        .from(docVersions)
        .where(inArray(docVersions.taskId, [...taskIds]))
    },
    async lifecycleQuestions(taskIds) {
      const { taskQuestions } = tablesOf(db)
      return db
        .select({
          taskId: taskQuestions.taskId,
          originNodeRunId: taskQuestions.originNodeRunId,
          sourceKind: taskQuestions.sourceKind,
          roleKind: taskQuestions.roleKind,
          confirmation: taskQuestions.confirmation,
          dispatchedAt: taskQuestions.dispatchedAt,
          triggerRunId: taskQuestions.triggerRunId,
          defaultTargetNodeId: taskQuestions.defaultTargetNodeId,
          overrideTargetNodeId: taskQuestions.overrideTargetNodeId,
        })
        .from(taskQuestions)
        .where(inArray(taskQuestions.taskId, [...taskIds]))
    },
    async hasPendingDocVersion(taskId) {
      const { docVersions } = tablesOf(db)
      return (
        (await first(
          db
            .select({ id: docVersions.id })
            .from(docVersions)
            .where(and(eq(docVersions.taskId, taskId), eq(docVersions.decision, 'pending')))
            .limit(1),
        )) !== undefined
      )
    },
    // RFC-654: moved verbatim from task-execution's idle-timeout persistence; the caller chunks the task ids.
    async committedDecisionTimes(taskIds) {
      const { collaborationGateOperations } = tablesOf(db)
      return db
        .select({
          taskId: collaborationGateOperations.taskId,
          committedAt: collaborationGateOperations.committedAt,
        })
        .from(collaborationGateOperations)
        .where(
          and(
            inArray(collaborationGateOperations.taskId, [...taskIds]),
            eq(collaborationGateOperations.operationKind, 'decide'),
            isNotNull(collaborationGateOperations.committedAt),
          ),
        )
    },
  }
}

export function createTaskNodeRunClarifyNav(
  db: PersistenceDb,
  taskExecutionParticipants: TaskExecutionParticipantBindings,
): NodeRunClarifyNav {
  return {
    async latestRoundStatusByRun(taskId) {
      const { clarifyRounds } = tablesOf(db)
      const liveRounds = await db
        .select({
          id: clarifyRounds.id,
          intermediaryNodeRunId: clarifyRounds.intermediaryNodeRunId,
          status: clarifyRounds.status,
          createdAt: clarifyRounds.createdAt,
        })
        .from(clarifyRounds)
        .where(eq(clarifyRounds.taskId, taskId))
      const history = await readClarifyHistory(db, taskExecutionParticipants, { taskId })
      const rounds = [
        ...liveRounds,
        ...history.filter((old) => !liveRounds.some((row) => row.id === old.id)),
      ]
      // 同 createdAt 保持原查询先见行，不增加排序或 id tie-break。
      const latestRoundByRun = new Map<string, (typeof rounds)[number]>()
      for (const round of rounds) {
        const previous = latestRoundByRun.get(round.intermediaryNodeRunId)
        if (previous === undefined || previous.createdAt < round.createdAt) {
          latestRoundByRun.set(round.intermediaryNodeRunId, round)
        }
      }
      return new Map([...latestRoundByRun].map(([id, round]) => [id, round.status]))
    },
    // RFC-682 (RFC-294 S17): moved verbatim from task-execution's node-run projection (HEAD 48971783,
    // `infrastructure/taskRouteOperations.ts`); not async — the pending query is handed back as is.
    reviewDocumentVersions(taskId) {
      const { docVersions } = tablesOf(db)
      return db
        .select({
          reviewNodeRunId: docVersions.reviewNodeRunId,
          createdAt: docVersions.createdAt,
          versionIndex: docVersions.versionIndex,
          decision: docVersions.decision,
          decidedAt: docVersions.decidedAt,
          decidedBy: docVersions.decidedBy,
          itemIndex: docVersions.itemIndex,
          roundGeneration: docVersions.roundGeneration,
          reviewIteration: docVersions.reviewIteration,
        })
        .from(docVersions)
        .where(eq(docVersions.taskId, taskId))
    },
  }
}

export function createTaskArchiveCollaborationSectionReader(
  taskExecutionParticipants: TaskExecutionParticipantBindings,
): TaskArchiveCollaborationSectionReader {
  return {
    async load(tx, taskIds) {
      const directives = taskExecutionParticipants.createTaskClarifyDirectivePersistence(tx)
      const {
        taskCollaborators,
        reviewNodeReviewers,
        taskQuestions,
        taskFeedback,
        collaborationGateOperations,
      } = tablesOf(tx)
      const {
        clarifyRounds,
        clarifyAnswers,
        clarifyAnswerDrafts,
        clarifyAnswerAttributions,
        collaborationGateArtifacts,
        docVersions,
        reviewComments,
      } = tablesOf(tx)
      const rounds = await chunkedAll(taskIds, (ids) =>
        tx.select().from(clarifyRounds).where(inArray(clarifyRounds.taskId, ids)),
      )
      const roundIds = rounds.map((row) => row.id)
      const operations = await chunkedAll(taskIds, (ids) =>
        tx
          .select()
          .from(collaborationGateOperations)
          .where(inArray(collaborationGateOperations.taskId, ids)),
      )
      const docs = await chunkedAll(taskIds, (ids) =>
        tx.select().from(docVersions).where(inArray(docVersions.taskId, ids)),
      )
      return {
        owner: 'C',
        dispositionEvidence: (await readDispositionArchives(tx, 'clarify_rounds')).filter((row) =>
          taskIds.includes(String(row.values.task_id)),
        ),
        rows: {
          task_collaborators: await chunkedAll(taskIds, (ids) =>
            tx.select().from(taskCollaborators).where(inArray(taskCollaborators.taskId, ids)),
          ),
          review_node_reviewers: await chunkedAll(taskIds, (ids) =>
            tx.select().from(reviewNodeReviewers).where(inArray(reviewNodeReviewers.taskId, ids)),
          ),
          task_questions: await chunkedAll(taskIds, (ids) =>
            tx.select().from(taskQuestions).where(inArray(taskQuestions.taskId, ids)),
          ),
          task_feedback: await chunkedAll(taskIds, (ids) =>
            tx.select().from(taskFeedback).where(inArray(taskFeedback.taskId, ids)),
          ),
          task_node_clarify_directives: await chunkedAll(taskIds, (ids) =>
            directives.archiveRows(ids),
          ),
          clarify_rounds: rounds,
          clarify_answers: await chunkedAll(roundIds, (ids) =>
            tx.select().from(clarifyAnswers).where(inArray(clarifyAnswers.roundId, ids)),
          ),
          clarify_answer_drafts: await chunkedAll(roundIds, (ids) =>
            tx.select().from(clarifyAnswerDrafts).where(inArray(clarifyAnswerDrafts.roundId, ids)),
          ),
          clarify_answer_attributions: await chunkedAll(roundIds, (ids) =>
            tx
              .select()
              .from(clarifyAnswerAttributions)
              .where(inArray(clarifyAnswerAttributions.roundId, ids)),
          ),
          collaboration_gate_operations: operations,
          collaboration_gate_artifacts: await chunkedAll(
            operations.map((row) => row.id),
            (ids) =>
              tx
                .select()
                .from(collaborationGateArtifacts)
                .where(inArray(collaborationGateArtifacts.operationId, ids)),
          ),
          doc_versions: docs,
          review_comments: await chunkedAll(
            docs.map((row) => row.id),
            (ids) =>
              tx.select().from(reviewComments).where(inArray(reviewComments.docVersionId, ids)),
          ),
        },
      }
    },
    // RFC-654: the same feedback delete as the task deletion's collaboration half (RFC-476).
    async deleteFeedback(tx, taskIds) {
      await createTaskDeletionCollaborationParticipantInTx(tx).deleteFeedback(taskIds)
    },
  }
}
