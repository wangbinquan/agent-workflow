// RFC-693 (RFC-294 S15 batch 11) — the clarify draft save's adapters (`application/ports/clarifyDraft.ts`; the use case is
// `application/clarify/clarifyDraft.ts`): the transaction runner forwards, inline, to the primitive HEAD fccd590's
// `clarifyAnswerWrite.ts` `saveDraft` called (`databaseSessionFor(db).transaction`) and opens the session on that
// transaction; each session member is one call of HEAD's transaction callback, verbatim — the round hold, the round read
// and the write from the question-key advisory lock on (the answer write port's `saveDraft`, built on the root handle and
// run on this transaction, as HEAD's seal store runs its seal). It decides nothing: no business error is built or thrown.
import { eq } from 'drizzle-orm'
import { databaseSessionFor, engineOf } from '@/platform/persistence/databaseTransaction'
import type { PersistenceDb, PersistenceTx } from '@/platform/persistence/persistenceDb'
import { tablesOf } from '@/platform/persistence/sessionTables'
import type { CollaborationClarifyDraftEventPublisher } from '../../application/ports/collaborationRouteOperations'
import type {
  ClarifyDraftDependencies,
  ClarifyDraftSession,
} from '../../application/ports/clarifyDraft'
import { createClarifyAnswerWritePort } from '../clarifyAnswerWrite'

/** The draft save's statements on its one transaction. The read hands back the pending query itself. */
export function createClarifyDraftSession(
  db: PersistenceDb,
  tx: PersistenceTx,
): ClarifyDraftSession {
  return Object.freeze<ClarifyDraftSession>({
    holdRound(roundId) {
      const { clarifyRounds } = tablesOf(tx)
      return engineOf(tx).holdAggregateRoot(tx, clarifyRounds, clarifyRounds.id, roundId)
    },
    round(roundId) {
      const { clarifyRounds } = tablesOf(tx)
      return tx.select().from(clarifyRounds).where(eq(clarifyRounds.id, roundId))
    },
    writeDraft(round, input) {
      return createClarifyAnswerWritePort(db).saveDraft(tx, round, input)
    },
  })
}

/** The draft save's dependencies on the root handle: the runner forwards inline to HEAD's primitive. */
export function createClarifyDraftDependencies(
  input: Readonly<{
    db: PersistenceDb
    draftEvents: CollaborationClarifyDraftEventPublisher
  }>,
): ClarifyDraftDependencies {
  const db = input.db
  return Object.freeze<ClarifyDraftDependencies>({
    transaction: <T>(body: (session: ClarifyDraftSession) => Promise<T>): Promise<T> =>
      databaseSessionFor(db).transaction(async (tx) => body(createClarifyDraftSession(db, tx))),
    draftEvents: input.draftEvents,
  })
}
