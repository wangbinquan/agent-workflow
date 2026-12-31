// The statements behind `application/callOffGates.ts`, and its transaction. They decide nothing.
import { and, eq, inArray, isNull } from 'drizzle-orm'
import { SYSTEM_DECIDER } from '@agent-workflow/shared'

import { releaseContentRowsInTx } from '@/platform/content/infrastructure/contentStore'
import { databaseSessionFor } from '@/platform/persistence/databaseTransaction'
import type { PersistenceDb, PersistenceTx } from '@/platform/persistence/persistenceDb'
import { tablesOf } from '@/platform/persistence/sessionTables'
import type { GateCallOffDependencies, GateCallOffSession } from '../application/ports/gateCallOff'
import { createClarifyAnswerWritePort } from './clarifyAnswerWrite'
import { collaborationFactsChangedAfterCommit } from './collaborationFactChanges'
import type { TaskExecutionParticipantBindings } from './taskExecutionParticipantBindings'

function createGateCallOffSession(
  db: PersistenceDb,
  tx: PersistenceTx,
  participants: TaskExecutionParticipantBindings,
): GateCallOffSession {
  return Object.freeze<GateCallOffSession>({
    fence(input) {
      return participants.fenceTaskWrite(tx, input)
    },
    lockTask(taskId) {
      return participants.createHumanGatePersistenceParticipantInTx(tx).lockTask(taskId)
    },
    waitingDocuments(gateRunIds) {
      const { docVersions } = tablesOf(tx)
      return tx
        .select({ id: docVersions.id })
        .from(docVersions)
        .where(
          and(
            inArray(docVersions.reviewNodeRunId, [...gateRunIds]),
            eq(docVersions.decision, 'pending'),
          ),
        )
    },
    documentComments(docVersionIds) {
      const { reviewComments } = tablesOf(tx)
      return tx
        .select()
        .from(reviewComments)
        .where(inArray(reviewComments.docVersionId, [...docVersionIds]))
    },
    releaseComments(rows, now) {
      return releaseContentRowsInTx(tx, 'review-comment', rows, now)
    },
    async retireDocuments({ taskId, docVersionIds, reason, retiredAt }) {
      const { docVersions, reviewComments } = tablesOf(tx)
      await tx
        .delete(reviewComments)
        .where(inArray(reviewComments.docVersionId, [...docVersionIds]))
      await tx
        .update(docVersions)
        .set({
          decision: 'superseded',
          decisionReason: reason,
          decidedBy: SYSTEM_DECIDER,
          decidedAt: retiredAt,
        })
        .where(inArray(docVersions.id, [...docVersionIds]))
      collaborationFactsChangedAfterCommit(tx, [taskId])
    },
    waitingRounds(gateRunIds) {
      const { clarifyRounds } = tablesOf(tx)
      return tx
        .select({
          id: clarifyRounds.id,
          kind: clarifyRounds.kind,
          intermediaryNodeRunId: clarifyRounds.intermediaryNodeRunId,
        })
        .from(clarifyRounds)
        .where(
          and(
            inArray(clarifyRounds.intermediaryNodeRunId, [...gateRunIds]),
            eq(clarifyRounds.status, 'awaiting_human'),
          ),
        )
    },
    closeRound(input) {
      return createClarifyAnswerWritePort(db).transition(
        { ...input, expectedStatus: 'awaiting_human' },
        tx,
      )
    },
    dropUnsentQuestions(gateRunId) {
      const { taskQuestions } = tablesOf(tx)
      return tx
        .delete(taskQuestions)
        .where(
          and(eq(taskQuestions.originNodeRunId, gateRunId), isNull(taskQuestions.dispatchedAt)),
        )
    },
  })
}

export function createGateCallOffDependencies(
  db: PersistenceDb,
  participants: TaskExecutionParticipantBindings,
): GateCallOffDependencies {
  return Object.freeze<GateCallOffDependencies>({
    transaction: <T>(body: (session: GateCallOffSession) => Promise<T>): Promise<T> =>
      databaseSessionFor(db).transaction(async (tx) =>
        body(createGateCallOffSession(db, tx, participants)),
      ),
  })
}
