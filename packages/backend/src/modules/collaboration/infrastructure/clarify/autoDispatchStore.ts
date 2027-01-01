// RFC-683 (RFC-294 S15 batch 5a) — the clarify automatic dispatch's adapters (`application/ports/clarifyAutoDispatch.ts`;
// the use cases are `application/clarify/autoDispatch.ts`):
//   · the reads on the root handle: each member is one statement (or task-execution participant call, or one shared
//     helper) of HEAD da32c89e7's `clarify/autoDispatch.ts`, verbatim, handed back as is; the operation's question
//     dispatch events go through the platform's by-operation read (`listCommittedEventPayloadsByOperation`) with HEAD's
//     literals (the table-ownership ledger's last entry);
//   · the execution permits, the node-run workspace rollback, the question dispatch (RFC-689: application's use cases on
//     the dependencies `../questions/questionDispatchStore.ts` builds on the same handle, per call), the clarify decision's
//     dependencies (RFC-693: `./clarifyDecisionStore.ts`, on the same handle), memory distillation, the compiled-E2E commit
//     barrier and the after-commit publication, forwarded with the root handle;
//   · the seal store (`./sealStore.ts`) on the same handle.
// It decides nothing: no business error is built or thrown here.
import { and, eq, inArray, isNotNull, isNull } from 'drizzle-orm'
import { listCommittedEventPayloadsByOperation } from '@/platform/events/committed/committedEventReads'
import { publishCommittedEventsAfterCommit } from '@/platform/events/committed/runtime'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { tablesOf } from '@/platform/persistence/sessionTables'
import type {
  ClarifyAutoDispatchDependencies,
  ClarifyAutoDispatchReads,
  ClarifyDeferredDispatchDependencies,
} from '../../application/ports/clarifyAutoDispatch'
import type { CollaborationMemoryDistillPort } from '../../application/ports/taskFeedbackMemoryDistill'
import type { ClarifyFollowupActivity } from '../../application/ports/clarifyFollowup'
import { waitAtHumanGateDecisionCommitBarrier } from '../humanGateDecisionE2eBarrier'
import type { TaskExecutionParticipantBindings } from '../taskExecutionParticipantBindings'
import {
  dispatchDeferredTaskQuestions,
  dispatchTaskQuestions,
  dispatchTaskQuestionsLeftBehind,
  handBackDeferredTaskQuestions,
} from '../../application/questions/questionDispatch'
import { createQuestionDispatchDependencies } from '../questions/questionDispatchStore'
import { loadSealedQuestionIds } from '../questions/taskQuestionEntries'
import { createClarifyDecisionDependencies } from './clarifyDecisionStore'
import { createClarifySealStore } from './sealStore'

/** The automatic dispatch's reads on the root handle. Statement reads hand back the pending query (it runs when awaited). */
export function createClarifyAutoDispatchReads(
  input: Readonly<{
    db: PersistenceDb
    taskExecutionParticipants: TaskExecutionParticipantBindings
  }>,
): ClarifyAutoDispatchReads {
  const db = input.db
  const taskExecutionParticipants = input.taskExecutionParticipants
  return Object.freeze<ClarifyAutoDispatchReads>({
    findDecisionRound(originNodeRunId) {
      const { clarifyRounds } = tablesOf(db)
      return db
        .select({
          id: clarifyRounds.id,
          kind: clarifyRounds.kind,
          taskId: clarifyRounds.taskId,
        })
        .from(clarifyRounds)
        .where(eq(clarifyRounds.intermediaryNodeRunId, originNodeRunId))
        .limit(1)
    },
    taskLifecycleRevisions(taskId) {
      return taskExecutionParticipants
        .createTaskGateQueries(db)
        .listContexts([taskId])
        .then((rows) => rows.map((row) => ({ lifecycleEventRevision: row.lifecycleEventRevision })))
    },
    findDispatchRound(originNodeRunId) {
      const { clarifyRounds } = tablesOf(db)
      return db
        .select({
          id: clarifyRounds.id,
          kind: clarifyRounds.kind,
          taskId: clarifyRounds.taskId,
          status: clarifyRounds.status,
          iteration: clarifyRounds.iteration,
          questionsJson: clarifyRounds.questionsJson,
          askingNodeRunId: clarifyRounds.askingNodeRunId,
          intermediaryNodeId: clarifyRounds.intermediaryNodeId,
        })
        .from(clarifyRounds)
        .where(eq(clarifyRounds.intermediaryNodeRunId, originNodeRunId))
        .limit(1)
    },
    taskDefinitions(taskId) {
      return taskExecutionParticipants
        .createTaskGateQueries(db)
        .listDefinitionContexts([taskId])
        .then((rows) =>
          rows.map((row) => ({
            worktreePath: row.worktreePath,
            workflowSnapshot: row.workflowSnapshot,
          })),
        )
    },
    sealedQuestionIds(originNodeRunId) {
      return loadSealedQuestionIds(db, originNodeRunId)
    },
    askerEntries(originNodeRunId) {
      const { taskQuestions } = tablesOf(db)
      return db
        .select({
          id: taskQuestions.id,
          questionId: taskQuestions.questionId,
          stagedAt: taskQuestions.stagedAt,
          stagedBy: taskQuestions.stagedBy,
        })
        .from(taskQuestions)
        .where(
          and(
            eq(taskQuestions.originNodeRunId, originNodeRunId),
            inArray(taskQuestions.roleKind, ['self', 'questioner']),
            isNull(taskQuestions.dispatchedAt),
            eq(taskQuestions.confirmation, 'open'),
            isNotNull(taskQuestions.sealedAt),
          ),
        )
    },
    undispatchedDesignerQuestions(originNodeRunId) {
      const { taskQuestions } = tablesOf(db)
      return db
        .select({ questionId: taskQuestions.questionId })
        .from(taskQuestions)
        .where(
          and(
            eq(taskQuestions.originNodeRunId, originNodeRunId),
            eq(taskQuestions.roleKind, 'designer'),
            isNull(taskQuestions.dispatchedAt),
          ),
        )
    },
    readRunWithCheckpoints(nodeRunId) {
      return taskExecutionParticipants.createNodeRunQueries(db).readWithCheckpoints(nodeRunId)
    },
    claimedEntries(entryIds) {
      const { taskQuestions } = tablesOf(db)
      return db
        .select({ id: taskQuestions.id })
        .from(taskQuestions)
        .where(and(inArray(taskQuestions.id, [...entryIds]), isNotNull(taskQuestions.dispatchedAt)))
    },
    listTaskRuns(taskId) {
      return taskExecutionParticipants.createNodeRunQueries(db).list({ taskId: taskId })
    },
    runsWithOutput(runIds) {
      return taskExecutionParticipants
        .createNodeOutputQueries(db)
        .runsWithOutput(runIds)
        .then((ids) => [...ids].map((nodeRunId) => ({ nodeRunId })))
        .then((rows) => rows.map((row) => ({ id: row.nodeRunId })))
    },
    dispatchedLedgerEntries(taskId) {
      const { taskQuestions } = tablesOf(db)
      return db
        .select({
          originNodeRunId: taskQuestions.originNodeRunId,
          triggerRunId: taskQuestions.triggerRunId,
          defaultTargetNodeId: taskQuestions.defaultTargetNodeId,
          overrideTargetNodeId: taskQuestions.overrideTargetNodeId,
          roleKind: taskQuestions.roleKind,
          sourceKind: taskQuestions.sourceKind,
        })
        .from(taskQuestions)
        .where(
          and(
            eq(taskQuestions.taskId, taskId),
            // RFC-162: 'echo' role deleted; self/questioner/designer are the whole deferred set.
            inArray(taskQuestions.roleKind, ['self', 'questioner', 'designer']),
            isNotNull(taskQuestions.dispatchedAt),
          ),
        )
    },
    roundShards(origins) {
      const { clarifyRounds } = tablesOf(db)
      return db
        .select({
          origin: clarifyRounds.intermediaryNodeRunId,
          shard: clarifyRounds.askingShardKey,
        })
        .from(clarifyRounds)
        .where(inArray(clarifyRounds.intermediaryNodeRunId, [...origins]))
    },
    roundDesignerTargets(originNodeRunId) {
      const { taskQuestions } = tablesOf(db)
      return db
        .select({
          defaultTargetNodeId: taskQuestions.defaultTargetNodeId,
          overrideTargetNodeId: taskQuestions.overrideTargetNodeId,
        })
        .from(taskQuestions)
        .where(
          and(
            eq(taskQuestions.originNodeRunId, originNodeRunId),
            eq(taskQuestions.roleKind, 'designer'),
            isNull(taskQuestions.dispatchedAt),
            eq(taskQuestions.confirmation, 'open'),
            isNotNull(taskQuestions.sealedAt),
          ),
        )
    },
    undispatchedDesignerEntries(taskId) {
      const { taskQuestions } = tablesOf(db)
      return db
        .select()
        .from(taskQuestions)
        .where(
          and(
            eq(taskQuestions.taskId, taskId),
            eq(taskQuestions.roleKind, 'designer'),
            isNull(taskQuestions.dispatchedAt),
            eq(taskQuestions.confirmation, 'open'),
            isNotNull(taskQuestions.sealedAt),
          ),
        )
    },
    undispatchedAskerKeys(taskId) {
      const { taskQuestions } = tablesOf(db)
      return db
        .select({
          originNodeRunId: taskQuestions.originNodeRunId,
          questionId: taskQuestions.questionId,
        })
        .from(taskQuestions)
        .where(
          and(
            eq(taskQuestions.taskId, taskId),
            inArray(taskQuestions.roleKind, ['self', 'questioner']),
            isNull(taskQuestions.dispatchedAt),
          ),
        )
    },
    findOperation(operationId) {
      const { collaborationGateOperations } = tablesOf(db)
      return db
        .select()
        .from(collaborationGateOperations)
        .where(eq(collaborationGateOperations.id, operationId))
        .limit(1)
    },
    pendingSealedEntry(taskId, originNodeRunId) {
      const { taskQuestions } = tablesOf(db)
      return db
        .select({ id: taskQuestions.id })
        .from(taskQuestions)
        .where(
          and(
            eq(taskQuestions.taskId, taskId),
            eq(taskQuestions.originNodeRunId, originNodeRunId),
            eq(taskQuestions.confirmation, 'open'),
            isNotNull(taskQuestions.sealedAt),
            isNull(taskQuestions.dispatchedAt),
          ),
        )
        .limit(1)
    },
    roundState(roundId) {
      const { clarifyRounds } = tablesOf(db)
      return db
        .select({ kind: clarifyRounds.kind, status: clarifyRounds.status })
        .from(clarifyRounds)
        .where(eq(clarifyRounds.id, roundId))
        .limit(1)
    },
    questionDispatchEventPayloads(operationId) {
      return listCommittedEventPayloadsByOperation(db, {
        producer: 'collaboration',
        family: 'questions',
        operationRef: operationId,
        eventType: 'collaboration.question-dispatch-committed.v1',
      })
    },
    dispatchEntryStates(ids) {
      const { taskQuestions } = tablesOf(db)
      return db
        .select({
          id: taskQuestions.id,
          defaultTargetNodeId: taskQuestions.defaultTargetNodeId,
          overrideTargetNodeId: taskQuestions.overrideTargetNodeId,
          dispatchedAt: taskQuestions.dispatchedAt,
        })
        .from(taskQuestions)
        .where(inArray(taskQuestions.id, [...ids]))
    },
  })
}

/**
 * Everything the automatic dispatch takes, on the root handle (the four collaboration adapters build one per call). RFC-697:
 * the seal store takes the application's follow-up registry from the same input.
 */
export function createClarifyAutoDispatchDependencies(
  input: Readonly<{
    db: PersistenceDb
    taskExecutionParticipants: TaskExecutionParticipantBindings
    memoryDistillEnqueuer: CollaborationMemoryDistillPort
    clarifyFollowups: ClarifyFollowupActivity
  }>,
): ClarifyAutoDispatchDependencies {
  const db = input.db
  const taskExecutionParticipants = input.taskExecutionParticipants
  return Object.freeze<ClarifyAutoDispatchDependencies>({
    reads: createClarifyAutoDispatchReads(input),
    seal: createClarifySealStore(input),
    permits: taskExecutionParticipants.executionPermits,
    loadWorkspaceRollback(taskId) {
      return taskExecutionParticipants.createNodeRunWorkspaceRollback(db).load(taskId)
    },
    dispatchTaskQuestions(taskId, entryIds, actor, committedEventIdentity) {
      return dispatchTaskQuestions(
        createQuestionDispatchDependencies({ db, taskExecutionParticipants }),
        taskId,
        entryIds,
        actor,
        committedEventIdentity,
        { mayWait: true },
      )
    },
    dispatchDeferredTaskQuestions(taskId, actor, opts) {
      return dispatchDeferredTaskQuestions(
        createQuestionDispatchDependencies({ db, taskExecutionParticipants }),
        taskId,
        actor,
        opts,
      )
    },
    decision: createClarifyDecisionDependencies(input),
    memoryDistillEnqueuer: input.memoryDistillEnqueuer,
    waitAtHumanGateDecisionCommitBarrier(barrier) {
      return waitAtHumanGateDecisionCommitBarrier(barrier)
    },
    publishAfterCommit(eventRefs) {
      return publishCommittedEventsAfterCommit(db, eventRefs)
    },
  })
}

/** The scheduler tick's deferred dispatch takes only the question dispatch (no seal, reads or memory). */
export function createClarifyDeferredDispatchDependencies(
  input: Readonly<{
    db: PersistenceDb
    taskExecutionParticipants: TaskExecutionParticipantBindings
  }>,
): ClarifyDeferredDispatchDependencies {
  const db = input.db
  const taskExecutionParticipants = input.taskExecutionParticipants
  return Object.freeze<ClarifyDeferredDispatchDependencies>({
    dispatchDeferredTaskQuestions(taskId, actor, opts) {
      return dispatchDeferredTaskQuestions(
        createQuestionDispatchDependencies({ db, taskExecutionParticipants }),
        taskId,
        actor,
        opts,
      )
    },
    handBackDeferredTaskQuestions(taskId) {
      return handBackDeferredTaskQuestions(
        createQuestionDispatchDependencies({ db, taskExecutionParticipants }),
        taskId,
      )
    },
    dispatchTaskQuestionsLeftBehind(taskId, actor, nodeIds) {
      return dispatchTaskQuestionsLeftBehind(
        createQuestionDispatchDependencies({ db, taskExecutionParticipants }),
        taskId,
        actor,
        nodeIds,
      )
    },
  })
}
