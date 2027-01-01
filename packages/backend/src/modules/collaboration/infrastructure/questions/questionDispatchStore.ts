// RFC-689 (RFC-294 S15 batch 7b) — the question dispatch's adapters (`application/ports/questionDispatch.ts`; the use
// cases are `application/questions/questionDispatch.ts`):
//   · the reads on the root handle: each member is one statement (or task-execution participant call, or the shared
//     output helper) of HEAD fdde7a191's `infrastructure/taskQuestionDispatch.ts`, verbatim, handed back as is;
//   · the transaction runner forwards, inline, to HEAD's one primitive (`databaseSessionFor(db).transaction`) and opens
//     the session on that transaction: each member is one call of HEAD's transaction callback, verbatim (the
//     task-execution human-gate persistence participant is built when the session is, as HEAD built it first in the
//     callback; the decision journal is stateless and built per call with the ports the member is given);
//   · the deferred markers' clear on the root handle and the dependency factory (the execution permits, RFC-684's round
//     reads and RFC-688's board reads on the same handle, the compiled-E2E barrier and the after-commit publication
//     forwarded with the root handle — the two modules RFC-683's goldens observe).
// It decides nothing: no business error is built or thrown here.
import { and, desc, eq, inArray, isNotNull, isNull, ne } from 'drizzle-orm'
import { publishCommittedEventsAfterCommit } from '@/platform/events/committed/runtime'
import { databaseSessionFor } from '@/platform/persistence/databaseTransaction'
import type { PersistenceDb, PersistenceTx } from '@/platform/persistence/persistenceDb'
import { first } from '@/platform/persistence/queryHelpers'
import { tablesOf, type PersistenceTables } from '@/platform/persistence/sessionTables'
import type {
  QuestionDispatchBorrowRound,
  QuestionDispatchCommittedEvent,
  QuestionDispatchDecisionEvent,
  QuestionDispatchDependencies,
  QuestionDispatchJournalPorts,
  QuestionDispatchOperationRow,
  QuestionDispatchReads,
  QuestionDispatchSession,
  QuestionDispatchStore,
} from '../../application/ports/questionDispatch'
import { createClarifyRoundReads } from '../clarify/roundStore'
import {
  appendHumanGateDecisionCommittedEvent,
  appendQuestionDispatchCommittedEvent,
  type HumanGateDecisionCommittedEventInput,
  type QuestionDispatchCommittedEventInput,
} from '../collaborationCommittedEvents'
import { waitAtHumanGateDecisionCommitBarrier } from '../humanGateDecisionE2eBarrier'
import { DatabaseHumanGateOperationJournal } from '../humanGateOperationJournal'
import { runIdsWithOutput } from '../nodeRunOutputPresence'
import type { TaskExecutionParticipantBindings } from '../taskExecutionParticipantBindings'
import { createTaskQuestionBoardReads } from './taskQuestionBoardStore'

/**
 * RFC-689: the port's structural rows and events are the persistence rows and the committed event inputs, key for key
 * and assignable both ways — a column or field added to (or retyped in) the source turns a slot into `never` and the
 * `true` below into a compile error (the idiom of RFC-681's `taskCreationParticipant.ts`; the entry is RFC-688's
 * `TaskQuestionEntry`, checked in `./taskQuestionBoardStore.ts`). The dispatch never sets an event's distillation source
 * or projection frames, so the check leaves those two optional fields out.
 */
type _Same<Port, Source> = [
  Exclude<keyof Port, keyof Source>,
  Exclude<keyof Source, keyof Port>,
] extends [never, never]
  ? Port extends Source
    ? Source extends Port
      ? true
      : never
    : never
  : never
type OperationRow = PersistenceTables['collaborationGateOperations']['$inferSelect']
type RoundRow = PersistenceTables['clarifyRounds']['$inferSelect']
const _OPERATION_IS_THE_ROW: _Same<
  QuestionDispatchOperationRow,
  Readonly<Pick<OperationRow, keyof QuestionDispatchOperationRow>>
> = true
const _BORROW_ROUND_IS_THE_ROW: _Same<
  QuestionDispatchBorrowRound,
  Readonly<Pick<RoundRow, keyof QuestionDispatchBorrowRound>>
> = true
const _DECISION_EVENT_IS_THE_INPUT: _Same<
  QuestionDispatchDecisionEvent,
  Omit<HumanGateDecisionCommittedEventInput, 'distillSourceEventId' | 'projectionFrames'>
> = true
const _QUESTION_EVENT_IS_THE_INPUT: _Same<
  QuestionDispatchCommittedEvent,
  Omit<QuestionDispatchCommittedEventInput, 'projectionFrames'>
> = true
void _OPERATION_IS_THE_ROW
void _BORROW_ROUND_IS_THE_ROW
void _DECISION_EVENT_IS_THE_INPUT
void _QUESTION_EVENT_IS_THE_INPUT

type Handle = Readonly<{
  db: PersistenceDb
  taskExecutionParticipants: TaskExecutionParticipantBindings
}>

/** What the dispatch's dependencies take: the caller's handle (the decision passes its journal ports per call). */
export type QuestionDispatchDependencyInput = Handle

/** The dispatch's reads on the root handle. Statement reads hand back the pending query (it runs when awaited). */
export function createQuestionDispatchReads(input: Handle): QuestionDispatchReads {
  const db = input.db
  const taskExecutionParticipants = input.taskExecutionParticipants
  return Object.freeze<QuestionDispatchReads>({
    replayOperations(taskId, gateRef) {
      const { collaborationGateOperations } = tablesOf(db)
      return db
        .select()
        .from(collaborationGateOperations)
        .where(
          and(
            eq(collaborationGateOperations.taskId, taskId),
            eq(collaborationGateOperations.gateKind, 'questions'),
            eq(collaborationGateOperations.gateRef, gateRef),
            eq(collaborationGateOperations.operationKind, 'decide'),
          ),
        )
        .orderBy(desc(collaborationGateOperations.createdAt))
    },
    deferredEntryIds(taskId) {
      const { taskQuestions } = tablesOf(db)
      return db
        .select({ id: taskQuestions.id })
        .from(taskQuestions)
        .where(
          and(
            eq(taskQuestions.taskId, taskId),
            isNotNull(taskQuestions.autoDispatchDeferredAt),
            isNull(taskQuestions.dispatchedAt),
            isNotNull(taskQuestions.stagedAt),
          ),
        )
    },
    dispatchContexts(taskId) {
      return taskExecutionParticipants
        .createTaskGateQueries(db)
        .listDispatchContexts([taskId])
        .then((rows) =>
          rows.map((row) => ({
            snapshot: row.workflowSnapshot,
            status: row.status,
            lifecycleEventRevision: row.lifecycleEventRevision,
            subjectKind: row.subjectKind,
            sourceId: row.sourceId,
            sourceName: row.sourceName,
            workgroupConfig: row.workgroupConfig,
          })),
        )
    },
    requestedEntries(taskId, entryIds) {
      const { taskQuestions } = tablesOf(db)
      return db
        .select()
        .from(taskQuestions)
        .where(
          and(
            inArray(taskQuestions.id, entryIds),
            eq(taskQuestions.taskId, taskId),
            isNull(taskQuestions.dispatchedAt),
            // RFC-128 P5-BC §5.2.14 step 2 — skip SUPERSEDED entries. A quick whole-round finalize marks
            // its round's sealed-undispatched self/q entries `confirmation='confirmed'` (their answer is
            // already in the whole-round continuation); re-dispatching one would double-execute. Normal
            // entries are 'open' at dispatch time (confirmTaskQuestion only runs post-handler), so this
            // is golden-lock for every non-superseded dispatch.
            eq(taskQuestions.confirmation, 'open'),
          ),
        )
    },
    roundStatuses(originIds) {
      const { clarifyRounds } = tablesOf(db)
      return db
        .select({
          origin: clarifyRounds.intermediaryNodeRunId,
          status: clarifyRounds.status,
        })
        .from(clarifyRounds)
        .where(inArray(clarifyRounds.intermediaryNodeRunId, originIds))
    },
    roundShards(originIds) {
      const { clarifyRounds } = tablesOf(db)
      return db
        .select({
          origin: clarifyRounds.intermediaryNodeRunId,
          askingShardKey: clarifyRounds.askingShardKey,
        })
        .from(clarifyRounds)
        .where(inArray(clarifyRounds.intermediaryNodeRunId, originIds))
    },
    openDesignerEntries(taskId) {
      const { taskQuestions } = tablesOf(db)
      return db
        .select()
        .from(taskQuestions)
        .where(
          and(
            eq(taskQuestions.taskId, taskId),
            eq(taskQuestions.roleKind, 'designer'),
            isNull(taskQuestions.dispatchedAt),
          ),
        )
    },
    originFrames(runIds) {
      return taskExecutionParticipants
        .createNodeRunQueries(db)
        .listFields({ runIds }, ['id', 'seq', 'containerRunId'])
    },
    dispatchedEntries(taskId) {
      const { taskQuestions } = tablesOf(db)
      return db
        .select()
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
    listDispatchFacts(taskId) {
      return taskExecutionParticipants.createNodeRunQueries(db).listDispatchFacts({ taskId })
    },
    isTaskDriven(taskId) {
      return taskExecutionParticipants.createTaskGateQueries(db).isDriven(taskId)
    },
    runIdsWithOutput(runIds) {
      return runIdsWithOutput(db, taskExecutionParticipants, runIds)
    },
    targetRuns(taskId, targetNodeId) {
      return taskExecutionParticipants.createNodeRunQueries(db).listWithCheckpoints({
        taskId,
        nodeId: targetNodeId,
      })
    },
    targetFamilyHistory(taskId, targetNodeId, shardKey) {
      return taskExecutionParticipants.createRunSelectionReader(db).familyHistory(taskId, {
        nodeId: targetNodeId,
        ...(shardKey === undefined ? {} : { shardKey }),
      })
    },
    latestGateRevision(gateRef) {
      const { collaborationGateOperations } = tablesOf(db)
      return first(
        db
          .select({ revision: collaborationGateOperations.resultGateRevision })
          .from(collaborationGateOperations)
          .where(
            and(
              eq(collaborationGateOperations.gateKind, 'questions'),
              eq(collaborationGateOperations.gateRef, gateRef),
              isNotNull(collaborationGateOperations.resultGateRevision),
            ),
          )
          .orderBy(desc(collaborationGateOperations.resultGateRevision))
          .limit(1),
      )
    },
    entryOrigin(entryId) {
      const { taskQuestions } = tablesOf(db)
      return db
        .select({ originNodeRunId: taskQuestions.originNodeRunId })
        .from(taskQuestions)
        .where(eq(taskQuestions.id, entryId))
        .limit(1)
    },
    hasDispatchedEntry(taskId) {
      const { taskQuestions } = tablesOf(db)
      return db
        .select({ id: taskQuestions.id })
        .from(taskQuestions)
        .where(and(eq(taskQuestions.taskId, taskId), isNotNull(taskQuestions.dispatchedAt)))
        .limit(1)
    },
    dispatchedDesignerEntries(taskId, iteration) {
      const { taskQuestions } = tablesOf(db)
      return db
        .select()
        .from(taskQuestions)
        .where(
          and(
            eq(taskQuestions.taskId, taskId),
            eq(taskQuestions.roleKind, 'designer'),
            eq(taskQuestions.loopIter, iteration),
            isNotNull(taskQuestions.dispatchedAt),
          ),
        )
    },
    dispatchedAskerEntries(taskId) {
      const { taskQuestions } = tablesOf(db)
      return db
        .select()
        .from(taskQuestions)
        .where(
          and(
            eq(taskQuestions.taskId, taskId),
            inArray(taskQuestions.roleKind, ['self', 'questioner']),
            isNotNull(taskQuestions.dispatchedAt),
          ),
        )
    },
    roundsOfOrigins(taskId, originIds) {
      const { clarifyRounds } = tablesOf(db)
      return db
        .select()
        .from(clarifyRounds)
        .where(
          and(
            eq(clarifyRounds.taskId, taskId),
            inArray(clarifyRounds.intermediaryNodeRunId, originIds),
          ),
        )
    },
  })
}

/** The decision journal on this transaction (stateless: the deployment's task lock and history restriction port). */
function journalOf(journal: QuestionDispatchJournalPorts): DatabaseHumanGateOperationJournal {
  return new DatabaseHumanGateOperationJournal(journal.taskLock, journal.historyRestrictions)
}

/** The dispatch's statements on its one transaction. Reads hand back the pending query itself. */
export function createQuestionDispatchSession(
  tx: PersistenceTx,
  taskExecutionParticipants: TaskExecutionParticipantBindings,
): QuestionDispatchSession {
  const taskHumanGate = taskExecutionParticipants.createHumanGatePersistenceParticipantInTx(tx)
  return Object.freeze<QuestionDispatchSession>({
    lockTask(taskId) {
      return taskHumanGate.lockTask(taskId)
    },
    taskContexts(taskId) {
      return taskExecutionParticipants
        .createTaskGateQueries(tx)
        .listContexts([taskId])
        .then((rows) =>
          rows.map((row) => ({
            status: row.status,
            lifecycleEventRevision: row.lifecycleEventRevision,
          })),
        )
    },
    latestGateRevision(journal, gateRef) {
      return journalOf(journal).latestGateRevisionTx({ tx, gateKind: 'questions', gateRef })
    },
    beginOperation(journal, begin) {
      return journalOf(journal).beginTx({ tx, ...begin })
    },
    markOperationPrepared(journal, prepared) {
      return journalOf(journal).markPreparedTx({ tx, ...prepared })
    },
    commitOperation(journal, commit) {
      return journalOf(journal).commitTx({ tx, ...commit })
    },
    completeOperation(journal, complete) {
      return journalOf(journal).completeTx({ tx, ...complete })
    },
    claimCheck(dispatchIds) {
      const { taskQuestions } = tablesOf(tx)
      // RFC-128 P5-BC §5.2.14 (Codex impl-gate finding B): the CAS re-checks `confirmation='open'` too.
      return tx
        .select({
          id: taskQuestions.id,
          override: taskQuestions.overrideTargetNodeId,
          def: taskQuestions.defaultTargetNodeId,
          origin: taskQuestions.originNodeRunId,
        })
        .from(taskQuestions)
        .where(
          and(
            inArray(taskQuestions.id, dispatchIds),
            isNull(taskQuestions.dispatchedAt),
            eq(taskQuestions.confirmation, 'open'),
          ),
        )
    },
    listDispatchFacts(taskId) {
      return taskExecutionParticipants.createNodeRunQueries(tx).listDispatchFacts({ taskId })
    },
    runsWithOutput(runIds) {
      return taskExecutionParticipants
        .createNodeOutputQueries(tx)
        .runsWithOutput(runIds)
        .then((ids) => [...ids].map((nodeRunId) => ({ nodeRunId })))
        .then((rows) => rows.map((row) => ({ nodeRunId: row.nodeRunId })))
    },
    dispatchedEntries(taskId) {
      const { taskQuestions } = tablesOf(tx)
      return tx
        .select()
        .from(taskQuestions)
        .where(
          and(
            eq(taskQuestions.taskId, taskId),
            inArray(taskQuestions.roleKind, ['self', 'questioner', 'designer']),
            isNotNull(taskQuestions.dispatchedAt),
          ),
        )
    },
    roundShards(originIds) {
      const { clarifyRounds } = tablesOf(tx)
      return tx
        .select({
          origin: clarifyRounds.intermediaryNodeRunId,
          askingShardKey: clarifyRounds.askingShardKey,
        })
        .from(clarifyRounds)
        .where(inArray(clarifyRounds.intermediaryNodeRunId, originIds))
    },
    stampDispatched(stamp) {
      const { taskQuestions } = tablesOf(tx)
      return tx
        .update(taskQuestions)
        .set({ dispatchedAt: stamp.now, dispatchedBy: stamp.dispatchedBy, updatedAt: stamp.now })
        .where(
          and(
            inArray(taskQuestions.id, stamp.entryIds),
            isNull(taskQuestions.dispatchedAt),
            eq(taskQuestions.confirmation, 'open'),
          ),
        )
    },
    stampDeferredMarkers(stamp) {
      const { taskQuestions } = tablesOf(tx)
      return tx
        .update(taskQuestions)
        .set({ autoDispatchDeferredAt: stamp.now, updatedAt: stamp.now })
        .where(and(inArray(taskQuestions.id, stamp.entryIds), isNull(taskQuestions.dispatchedAt)))
    },
    stampStaged(stamp) {
      const { taskQuestions } = tablesOf(tx)
      return tx
        .update(taskQuestions)
        .set({ stagedAt: stamp.now, stagedBy: stamp.stagedBy, updatedAt: stamp.now })
        .where(
          and(
            inArray(taskQuestions.id, stamp.entryIds),
            isNull(taskQuestions.dispatchedAt),
            isNull(taskQuestions.stagedAt),
          ),
        )
    },
    nodeRunMint() {
      return taskExecutionParticipants.createHumanGateNodeRunMintParticipantInTx(tx)
    },
    bindTriggerRun(bind) {
      const { taskQuestions } = tablesOf(tx)
      return tx
        .update(taskQuestions)
        .set({ triggerRunId: bind.triggerRunId, updatedAt: bind.now })
        .where(inArray(taskQuestions.id, bind.entryIds))
    },
    stampSealed(stamp) {
      const { taskQuestions } = tablesOf(tx)
      return tx
        .update(taskQuestions)
        .set({ sealedAt: stamp.now, updatedAt: stamp.now })
        .where(
          and(
            inArray(taskQuestions.id, stamp.entryIds),
            isNull(taskQuestions.sealedAt),
            ne(taskQuestions.sourceKind, 'manual'),
          ),
        )
    },
    humanGateProjection(runIds) {
      return taskExecutionParticipants.createNodeRunQueries(tx).humanGateProjection(runIds)
    },
    acceptGateDecision(input) {
      return taskExecutionParticipants
        .createTaskDecisionParticipantInTx(tx)
        .acceptGateDecisionTx(input)
    },
    appendDecisionEvent(input) {
      return appendHumanGateDecisionCommittedEvent(tx, input)
    },
    appendQuestionDispatchEvent(input) {
      return appendQuestionDispatchCommittedEvent(tx, input)
    },
    appendNodeStatusEvent(input) {
      return taskExecutionParticipants.createTaskNodeStatusEventsParticipantInTx(tx).append(input)
    },
  })
}

/** The dispatch's store on the root handle: the runner forwards inline to HEAD's primitive and opens the session. */
export function createQuestionDispatchStore(input: Handle): QuestionDispatchStore {
  const db = input.db
  const taskExecutionParticipants = input.taskExecutionParticipants
  return Object.freeze<QuestionDispatchStore>({
    transaction: <T>(body: (session: QuestionDispatchSession) => Promise<T>): Promise<T> =>
      databaseSessionFor(db).transaction(async (tx) =>
        body(createQuestionDispatchSession(tx, taskExecutionParticipants)),
      ),
    clearDeferredMarkers(entryIds, updatedAt) {
      const { taskQuestions } = tablesOf(db)
      return db
        .update(taskQuestions)
        .set({ autoDispatchDeferredAt: null, updatedAt })
        .where(and(inArray(taskQuestions.id, entryIds), isNull(taskQuestions.dispatchedAt)))
    },
  })
}

/** Everything the dispatch's use cases take, on the caller's handle (the adapters build one per call). */
export function createQuestionDispatchDependencies(
  input: QuestionDispatchDependencyInput,
): QuestionDispatchDependencies {
  const db = input.db
  return Object.freeze<QuestionDispatchDependencies>({
    reads: createQuestionDispatchReads(input),
    store: createQuestionDispatchStore(input),
    permits: input.taskExecutionParticipants.executionPermits,
    readinessReads: createClarifyRoundReads(input),
    boardReads: createTaskQuestionBoardReads(input),
    waitAtHumanGateDecisionCommitBarrier(barrier) {
      return waitAtHumanGateDecisionCommitBarrier(barrier)
    },
    publishAfterCommit(eventRefs) {
      return publishCommittedEventsAfterCommit(db, eventRefs)
    },
  })
}
