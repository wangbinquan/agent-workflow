// RFC-688 (RFC-294 S15 batch 7a) — the question board's adapters (`application/ports/taskQuestionBoard.ts`; the use
// cases are `application/questions/taskQuestionBoard.ts`):
//   · the reads on the root handle: each member is one statement (or task-execution participant call, or one shared
//     helper) of HEAD a7c921f7f's `infrastructure/taskQuestions.ts`, verbatim, handed back as is;
//   · the transaction runner forwards, inline, to HEAD's one primitive (`databaseSessionFor(db).transaction`) and opens
//     the session on that transaction: each member is one call of HEAD's transaction callbacks, verbatim (the round
//     reconcile is the shared write protocol, `./taskQuestionEntries.ts`);
//   · the three writes on the root handle (confirm, stage, unstage) and the dependency factory (the execution permits,
//     the command context the manual question opens its gate on, built with HEAD's input).
// It decides nothing: no business error is built or thrown here.
import { and, asc, eq, isNull } from 'drizzle-orm'
import type { HistoryRestrictionPort } from '@/platform/contracts/historyRestriction'
import { databaseSessionFor } from '@/platform/persistence/databaseTransaction'
import type { PersistenceDb, PersistenceTx } from '@/platform/persistence/persistenceDb'
import { affectedRows } from '@/platform/persistence/queryHelpers'
import { tablesOf, type PersistenceTables } from '@/platform/persistence/sessionTables'
import type { CollaborationTaskRolePolicy } from '../../application/ports/collaborationTaskRolePolicy'
import type {
  TaskQuestionBoardDependencies,
  TaskQuestionBoardReads,
  TaskQuestionBoardSession,
  TaskQuestionBoardStore,
  TaskQuestionEntry,
} from '../../application/ports/taskQuestionBoard'
import type { HumanGateTaskLockPort } from '../../composition/required-ports'
import { readClarifyAnswerProjection } from '../clarifyAnswerQueries'
import { createCollaborationCommandContext } from '../collaborationCommandContext'
import { readHoldingQuestions } from '../holdingQuestions'
import { runIdsWithOutput } from '../nodeRunOutputPresence'
import type { TaskExecutionParticipantBindings } from '../taskExecutionParticipantBindings'
import { readTaskRunPlaces } from '../taskRunPlaces'
import { reconcileRoundEntriesTx } from './taskQuestionEntries'

/**
 * RFC-688: the port's structural entry is the `task_questions` row, key for key and assignable both ways — a column
 * added to (or retyped in) the table turns a slot into `never` and the `true` below into a compile error (the idiom of
 * RFC-681's `taskCreationParticipant.ts`; the round is RFC-683's `ClarifySealRound`, checked in `../clarify/sealStore.ts`).
 */
type _SameRow<Port, Row> = [
  Exclude<keyof Port, keyof Row>,
  Exclude<keyof Row, keyof Port>,
] extends [never, never]
  ? Port extends Row
    ? Row extends Port
      ? true
      : never
    : never
  : never
const _BOARD_ENTRY_IS_THE_ROW: _SameRow<
  TaskQuestionEntry,
  PersistenceTables['taskQuestions']['$inferSelect']
> = true
void _BOARD_ENTRY_IS_THE_ROW

type Handle = Readonly<{
  db: PersistenceDb
  taskExecutionParticipants: TaskExecutionParticipantBindings
}>

/** What the board's dependencies take: the caller's handle and the deployment's gate policies. */
export type TaskQuestionBoardDependencyInput = Handle &
  Readonly<{
    taskLock: HumanGateTaskLockPort
    historyRestrictions: HistoryRestrictionPort
    taskRolePolicy: CollaborationTaskRolePolicy
  }>

/** The board's reads on the root handle. Statement reads hand back the pending query (it runs when awaited). */
export function createTaskQuestionBoardReads(input: Handle): TaskQuestionBoardReads {
  const db = input.db
  const taskExecutionParticipants = input.taskExecutionParticipants
  return Object.freeze<TaskQuestionBoardReads>({
    rounds(taskId) {
      const { clarifyRounds } = tablesOf(db)
      return db
        .select()
        .from(clarifyRounds)
        .where(eq(clarifyRounds.taskId, taskId))
        .orderBy(asc(clarifyRounds.createdAt), asc(clarifyRounds.id))
    },
    taskStatuses(taskId) {
      return taskExecutionParticipants
        .createTaskGateQueries(db)
        .listContexts([taskId])
        .then((rows) => rows.map((row) => ({ status: row.status })))
    },
    entries(taskId) {
      const { taskQuestions } = tablesOf(db)
      return db
        .select()
        .from(taskQuestions)
        .where(eq(taskQuestions.taskId, taskId))
        .orderBy(asc(taskQuestions.createdAt), asc(taskQuestions.id))
    },
    taskRuns(taskId) {
      return taskExecutionParticipants.createNodeRunQueries(db).list({ taskId: taskId })
    },
    runPlaces(taskId) {
      return readTaskRunPlaces(db, taskExecutionParticipants, taskId)
    },
    holdingQuestions(taskId) {
      return readHoldingQuestions(db, taskId)
    },
    runIdsWithOutput(runIds) {
      return runIdsWithOutput(db, taskExecutionParticipants, runIds)
    },
    answerProjection(round) {
      return readClarifyAnswerProjection(db, round)
    },
    entry(entryId) {
      const { taskQuestions } = tablesOf(db)
      return db.select().from(taskQuestions).where(eq(taskQuestions.id, entryId)).limit(1)
    },
    roundByOrigin(originNodeRunId) {
      const { clarifyRounds } = tablesOf(db)
      return db
        .select()
        .from(clarifyRounds)
        .where(eq(clarifyRounds.intermediaryNodeRunId, originNodeRunId))
        .limit(1)
    },
    nodeRunIds(taskId, nodeId) {
      return taskExecutionParticipants
        .createNodeRunQueries(db)
        .listFields({ taskId, nodeId, limit: 1 }, ['id'])
    },
    definitionContexts(taskId) {
      return taskExecutionParticipants
        .createTaskGateQueries(db)
        .listDefinitionContexts([taskId])
        .then((rows) => rows.map((row) => ({ snapshot: row.workflowSnapshot })))
    },
    dispatchContexts(taskId) {
      return taskExecutionParticipants.createTaskGateQueries(db).listDispatchContexts([taskId])
    },
    roundStatus(originNodeRunId) {
      const { clarifyRounds } = tablesOf(db)
      return db
        .select({ status: clarifyRounds.status })
        .from(clarifyRounds)
        .where(eq(clarifyRounds.intermediaryNodeRunId, originNodeRunId))
        .limit(1)
    },
  })
}

/** The board's statements on one transaction. Reads hand back the pending query itself. */
export function createTaskQuestionBoardSession(tx: PersistenceTx): TaskQuestionBoardSession {
  return Object.freeze<TaskQuestionBoardSession>({
    reconcileRoundEntries(round) {
      return reconcileRoundEntriesTx(tx, round)
    },
    undispatchedEntry(entryId) {
      const { taskQuestions } = tablesOf(tx)
      return tx
        .select({ id: taskQuestions.id })
        .from(taskQuestions)
        .where(and(eq(taskQuestions.id, entryId), isNull(taskQuestions.dispatchedAt)))
    },
    retargetManualEntry(retarget) {
      const { taskQuestions } = tablesOf(tx)
      return tx
        .update(taskQuestions)
        .set({
          overrideTargetNodeId: retarget.overrideTargetNodeId,
          lastReassignedBy: retarget.lastReassignedBy,
          lastReassignedAt: retarget.lastReassignedAt,
          updatedAt: retarget.updatedAt,
        })
        .where(and(eq(taskQuestions.id, retarget.entryId), isNull(taskQuestions.dispatchedAt)))
    },
    designerEntryState(key) {
      const { taskQuestions } = tablesOf(tx)
      return tx
        .select({ id: taskQuestions.id, dispatchedAt: taskQuestions.dispatchedAt })
        .from(taskQuestions)
        .where(
          and(
            eq(taskQuestions.originNodeRunId, key.originNodeRunId),
            eq(taskQuestions.questionId, key.questionId),
            eq(taskQuestions.roleKind, 'designer'),
          ),
        )
    },
    deleteEntry(entryId) {
      const { taskQuestions } = tablesOf(tx)
      return tx.delete(taskQuestions).where(eq(taskQuestions.id, entryId))
    },
    designerEntry(key) {
      const { taskQuestions } = tablesOf(tx)
      return tx
        .select()
        .from(taskQuestions)
        .where(
          and(
            eq(taskQuestions.originNodeRunId, key.originNodeRunId),
            eq(taskQuestions.questionId, key.questionId),
            eq(taskQuestions.roleKind, 'designer'),
          ),
        )
    },
    retargetDesignerEntry(retarget) {
      const { taskQuestions } = tablesOf(tx)
      return tx
        .update(taskQuestions)
        .set({
          defaultTargetNodeId: retarget.defaultTargetNodeId,
          overrideTargetNodeId: null,
          lastReassignedBy: retarget.lastReassignedBy,
          lastReassignedAt: retarget.lastReassignedAt,
          updatedAt: retarget.updatedAt,
        })
        .where(eq(taskQuestions.id, retarget.entryId))
    },
    insertDesignerEntry(row) {
      const { taskQuestions } = tablesOf(tx)
      return tx
        .insert(taskQuestions)
        .values(row)
        .onConflictDoNothing({
          target: [taskQuestions.originNodeRunId, taskQuestions.questionId, taskQuestions.roleKind],
        })
    },
  })
}

/** The board's store on the root handle: the runner forwards inline to HEAD's primitive and opens the session. */
export function createTaskQuestionBoardStore(input: Handle): TaskQuestionBoardStore {
  const db = input.db
  return Object.freeze<TaskQuestionBoardStore>({
    transaction: <T>(body: (session: TaskQuestionBoardSession) => Promise<T>): Promise<T> =>
      databaseSessionFor(db).transaction(async (tx) => body(createTaskQuestionBoardSession(tx))),
    confirm(confirmation) {
      const { taskQuestions } = tablesOf(db)
      return db
        .update(taskQuestions)
        .set({
          confirmation: 'confirmed',
          confirmedBy: confirmation.confirmedBy,
          confirmedByRole: confirmation.confirmedByRole,
          confirmedAt: confirmation.confirmedAt,
          updatedAt: confirmation.updatedAt,
        })
        .where(
          and(eq(taskQuestions.id, confirmation.entryId), eq(taskQuestions.confirmation, 'open')),
        )
    },
    stage(stage) {
      const { taskQuestions } = tablesOf(db)
      return db
        .update(taskQuestions)
        .set({
          stagedAt: stage.stagedAt,
          stagedBy: stage.stagedBy,
          autoDispatchDeferredAt: null,
          updatedAt: stage.updatedAt,
        })
        .where(and(eq(taskQuestions.id, stage.entryId), isNull(taskQuestions.dispatchedAt)))
        .then((result) => affectedRows(result))
    },
    unstage(unstage) {
      const { taskQuestions } = tablesOf(db)
      return db
        .update(taskQuestions)
        .set({
          stagedAt: null,
          stagedBy: unstage.takenOutBy,
          autoDispatchDeferredAt: null,
          updatedAt: unstage.updatedAt,
        })
        .where(
          and(
            eq(taskQuestions.originNodeRunId, unstage.originNodeRunId),
            eq(taskQuestions.questionId, unstage.questionId),
            isNull(taskQuestions.dispatchedAt),
          ),
        )
    },
  })
}

/** Everything the board's use cases take, on the caller's handle (the route adapter builds one per call). */
export function createTaskQuestionBoardDependencies(
  input: TaskQuestionBoardDependencyInput,
): TaskQuestionBoardDependencies {
  return Object.freeze<TaskQuestionBoardDependencies>({
    reads: createTaskQuestionBoardReads(input),
    store: createTaskQuestionBoardStore(input),
    permits: input.taskExecutionParticipants.executionPermits,
    commandContext: () =>
      createCollaborationCommandContext({
        taskExecutionParticipants: input.taskExecutionParticipants,
        db: input.db,
        taskLock: input.taskLock,
        historyRestrictions: input.historyRestrictions,
        taskRolePolicy: input.taskRolePolicy,
      }),
  })
}
