import type { TaskExecutionParticipantBindings } from './taskExecutionParticipantBindings'
// RFC-693 (RFC-294 S15 batch 11): the follow-up store's read and append are application's
// (`application/clarify/clarifyFollowupStore.ts`). This file keeps the reader (each member one statement or participant
// call of HEAD fccd590's `read` helper, verbatim, on the handle it is built on — the root handle or the append's
// transaction), the append's session (the reader on the transaction, the round lock and the answer write port's question
// append), the runner (forwarding inline to `databaseSessionFor(db).transaction`) and the store's binding factory, whose
// signature the follow-up operations and the behaviour suites keep. It decides nothing.
import { readClarifyAnswerProjection } from './clarifyAnswerQueries'
import { createClarifyAnswerWritePort, lockClarifyRound } from './clarifyAnswerWrite'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { and, eq, isNotNull } from 'drizzle-orm'
import type { PersistenceDb, PersistenceTx } from '@/platform/persistence/persistenceDb'
import { databaseSessionFor } from '@/platform/persistence/databaseTransaction'
import {
  appendClarifyFollowup,
  readClarifyFollowup,
} from '../application/clarify/clarifyFollowupStore'
import type {
  ClarifyFollowupReader,
  ClarifyFollowupSession,
  ClarifyFollowupStore,
  ClarifyFollowupStoreDependencies,
} from '../application/ports/clarifyFollowup'
import type { CollaborationClarifyDraftEventPublisher } from '../application/ports/collaborationRouteOperations'

type Reader = PersistenceDb | PersistenceTx

/** The follow-up read's statements on `reader` (the root handle or a transaction). Reads hand back the pending query. */
export function createClarifyFollowupReader(
  reader: Reader,
  taskExecutionParticipants: TaskExecutionParticipantBindings,
): ClarifyFollowupReader {
  return Object.freeze<ClarifyFollowupReader>({
    round(nodeRunId) {
      const { clarifyRounds } = tablesOf(reader)
      return reader
        .select()
        .from(clarifyRounds)
        .where(eq(clarifyRounds.intermediaryNodeRunId, nodeRunId))
        .limit(1)
    },
    taskDefinitions(taskId) {
      return taskExecutionParticipants
        .createTaskGateQueries(reader)
        .listDefinitionContexts([taskId])
        .then((rows) =>
          rows.map((row) => ({ status: row.status, workflowSnapshot: row.workflowSnapshot })),
        )
    },
    sealedQuestionIds(nodeRunId) {
      const { taskQuestions } = tablesOf(reader)
      return reader
        .select({ questionId: taskQuestions.questionId })
        .from(taskQuestions)
        .where(and(eq(taskQuestions.originNodeRunId, nodeRunId), isNotNull(taskQuestions.sealedAt)))
    },
    answerProjection(round) {
      return readClarifyAnswerProjection(reader, round)
    },
  })
}

/** The append's statements on its one transaction: the reader's on the transaction, the lock and the append. */
export function createClarifyFollowupSession(
  db: PersistenceDb,
  tx: PersistenceTx,
  taskExecutionParticipants: TaskExecutionParticipantBindings,
): ClarifyFollowupSession {
  return Object.freeze<ClarifyFollowupSession>({
    ...createClarifyFollowupReader(tx, taskExecutionParticipants),
    lockRound(roundId) {
      return lockClarifyRound(tx, roundId)
    },
    appendQuestions(roundId, revision) {
      return createClarifyAnswerWritePort(db).appendQuestions(tx, roundId, revision)
    },
  })
}

/** The follow-up store's dependencies on the root handle: the runner forwards inline to HEAD's primitive. */
export function createClarifyFollowupStoreDependencies(
  db: PersistenceDb,
  taskExecutionParticipants: TaskExecutionParticipantBindings,
  events: CollaborationClarifyDraftEventPublisher,
): ClarifyFollowupStoreDependencies {
  return Object.freeze<ClarifyFollowupStoreDependencies>({
    reads: createClarifyFollowupReader(db, taskExecutionParticipants),
    transaction: <T>(body: (session: ClarifyFollowupSession) => Promise<T>): Promise<T> =>
      databaseSessionFor(db).transaction(async (tx) =>
        body(createClarifyFollowupSession(db, tx, taskExecutionParticipants)),
      ),
    events,
  })
}

export function createClarifyFollowupStore(
  db: PersistenceDb,
  taskExecutionParticipants: TaskExecutionParticipantBindings,
  events: CollaborationClarifyDraftEventPublisher,
): ClarifyFollowupStore {
  const dependencies = createClarifyFollowupStoreDependencies(db, taskExecutionParticipants, events)
  return {
    async read(nodeRunId, parentId) {
      return readClarifyFollowup(dependencies.reads, nodeRunId, parentId)
    },
    async append(nodeRunId, request, additions, signal, editor) {
      return appendClarifyFollowup(dependencies, nodeRunId, request, additions, signal, editor)
    },
  }
}
