// RFC-683 (RFC-294 S15 batch 5a) — the clarify answer seal's persistence adapter (`application/ports/clarifySeal.ts`; the
// use case is `application/clarify/sealRound.ts`):
//   · the transaction runner forwards, inline, to the primitive HEAD da32c89e7's `clarify/seal.ts` called
//     (`databaseSessionFor(db).transaction`) and opens the session on that transaction;
//   · the session: each member is one call of HEAD's transaction callback, verbatim (the task-execution human-gate
//     participant is built once per transaction, at the start of the callback, as HEAD built it);
//   · the round identity read before the transaction, the follow-up activity check and the after-commit publication.
// It decides nothing: no business error is built or thrown here (the follow-up registry refuses itself, as in HEAD).
import { and, eq, inArray, isNull } from 'drizzle-orm'
import { publishCommittedEventsAfterCommit } from '@/platform/events/committed/runtime'
import { databaseSessionFor } from '@/platform/persistence/databaseTransaction'
import type { PersistenceDb, PersistenceTx } from '@/platform/persistence/persistenceDb'
import { tablesOf, type PersistenceTables } from '@/platform/persistence/sessionTables'
import type {
  ClarifySealRound,
  ClarifySealSession,
  ClarifySealStore,
} from '../../application/ports/clarifySeal'
import { readClarifyAnswerProjection } from '../clarifyAnswerQueries'
import { createClarifyAnswerWritePort, lockClarifyRound } from '../clarifyAnswerWrite'
import { assertClarifyFollowupIdle } from '../clarifyFollowupActivity'
import { appendHumanGateDecisionCommittedEvent } from '../collaborationCommittedEvents'
import type { TaskExecutionParticipantBindings } from '../taskExecutionParticipantBindings'
import { reconcileRoundEntriesTx } from '../questions/taskQuestionEntries'

/**
 * RFC-683: the port's structural round is the `clarify_rounds` row, key for key and assignable both ways — a column added
 * to (or retyped in) the table turns a slot into `never` and the `true` below into a compile error (the idiom of RFC-681's
 * `taskCreationParticipant.ts`).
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
const _SEAL_ROUND_IS_THE_ROW: _SameRow<
  ClarifySealRound,
  PersistenceTables['clarifyRounds']['$inferSelect']
> = true
void _SEAL_ROUND_IS_THE_ROW

/** The seal's statements on one transaction. Reads hand back the pending query itself (it runs when awaited). */
export function createClarifySealSession(
  db: PersistenceDb,
  tx: PersistenceTx,
  taskExecutionParticipants: TaskExecutionParticipantBindings,
): ClarifySealSession {
  const taskHumanGate = taskExecutionParticipants.createHumanGatePersistenceParticipantInTx(tx)
  return Object.freeze<ClarifySealSession>({
    lockTask(taskId) {
      return taskHumanGate.lockTask(taskId)
    },
    lockRound(roundId) {
      return lockClarifyRound(tx, roundId)
    },
    findRound(originNodeRunId) {
      const { clarifyRounds } = tablesOf(tx)
      return tx
        .select()
        .from(clarifyRounds)
        .where(eq(clarifyRounds.intermediaryNodeRunId, originNodeRunId))
        .limit(1)
    },
    taskStatuses(taskId) {
      return taskExecutionParticipants
        .createTaskGateQueries(tx)
        .listContexts([taskId])
        .then((rows) => rows.map((row) => ({ status: row.status })))
    },
    listEntryStates(originNodeRunId) {
      const { taskQuestions } = tablesOf(tx)
      return tx
        .select({
          questionId: taskQuestions.questionId,
          sealedAt: taskQuestions.sealedAt,
          stagedAt: taskQuestions.stagedAt,
          dispatchedAt: taskQuestions.dispatchedAt,
          roleKind: taskQuestions.roleKind,
        })
        .from(taskQuestions)
        .where(eq(taskQuestions.originNodeRunId, originNodeRunId))
    },
    readAnswerProjection(round) {
      return readClarifyAnswerProjection(tx, round)
    },
    writeSeal(roundId, transition) {
      return createClarifyAnswerWritePort(db).seal(tx, roundId, transition)
    },
    completeClarifyRun(originNodeRunId, now) {
      return taskHumanGate.completeClarifyRun(originNodeRunId, now)
    },
    reconcileRoundEntries(round) {
      return reconcileRoundEntriesTx(tx, round)
    },
    stampSealed(stamp) {
      const { taskQuestions } = tablesOf(tx)
      return tx
        .update(taskQuestions)
        .set({ sealedAt: stamp.now, sealedBy: stamp.setBy, updatedAt: stamp.now })
        .where(
          and(
            eq(taskQuestions.originNodeRunId, stamp.originNodeRunId),
            inArray(taskQuestions.questionId, [...stamp.questionIds]),
            isNull(taskQuestions.sealedAt),
          ),
        )
    },
    stampResealed(stamp) {
      const { taskQuestions } = tablesOf(tx)
      return tx
        .update(taskQuestions)
        .set({ sealedAt: stamp.now, sealedBy: stamp.setBy, updatedAt: stamp.now })
        .where(
          and(
            eq(taskQuestions.originNodeRunId, stamp.originNodeRunId),
            inArray(taskQuestions.questionId, [...stamp.questionIds]),
          ),
        )
    },
    stampStaged(stamp) {
      const { taskQuestions } = tablesOf(tx)
      return tx
        .update(taskQuestions)
        .set({ stagedAt: stamp.now, stagedBy: stamp.setBy, updatedAt: stamp.now })
        .where(
          and(
            eq(taskQuestions.originNodeRunId, stamp.originNodeRunId),
            inArray(taskQuestions.questionId, [...stamp.questionIds]),
            isNull(taskQuestions.stagedAt),
          ),
        )
    },
    setDirective(taskId, nodeId, directive, setBy, shardKey, now) {
      return taskExecutionParticipants
        .createTaskClarifyDirectivePersistence(tx)
        .setInTx(taskId, nodeId, directive, setBy, shardKey, now)
    },
    appendNodeStatusEvent(input) {
      return taskExecutionParticipants.createTaskNodeStatusEventsParticipantInTx(tx).append(input)
    },
    appendDecisionEvent(input) {
      return appendHumanGateDecisionCommittedEvent(tx, input)
    },
    acceptDecision(participant, input) {
      return participant?.acceptTx({ tx, ...input })
    },
  })
}

/**
 * The seal store on the root handle: the runner forwards inline to HEAD's primitive and opens the session. RFC-697: the
 * follow-up check reads the application's registry the caller hands in (bootstrap builds one per application).
 */
export function createClarifySealStore(
  input: Readonly<{
    db: PersistenceDb
    taskExecutionParticipants: TaskExecutionParticipantBindings
    clarifyFollowups: Parameters<typeof assertClarifyFollowupIdle>[0]
  }>,
): ClarifySealStore {
  const db = input.db
  return Object.freeze<ClarifySealStore>({
    findRoundIdentity(originNodeRunId) {
      const { clarifyRounds } = tablesOf(db)
      return db
        .select({ id: clarifyRounds.id, taskId: clarifyRounds.taskId })
        .from(clarifyRounds)
        .where(eq(clarifyRounds.intermediaryNodeRunId, originNodeRunId))
        .limit(1)
    },
    transaction: <T>(body: (session: ClarifySealSession) => Promise<T>): Promise<T> =>
      databaseSessionFor(db).transaction(async (tx) =>
        body(createClarifySealSession(db, tx, input.taskExecutionParticipants)),
      ),
    assertFollowupIdle(originNodeRunId) {
      assertClarifyFollowupIdle(input.clarifyFollowups, originNodeRunId)
    },
    publishAfterCommit(eventRefs) {
      return publishCommittedEventsAfterCommit(db, eventRefs)
    },
  })
}
