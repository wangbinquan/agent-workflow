// RFC-733 (RFC-294 W9-D) — the single-aggregate write transaction of RFC-349, composed from the two production primitives:
// the neutral session's READ COMMITTED transaction and the capability matrix's row lock on the aggregate root (the task row).
//
// It was `modules/task-execution/infrastructure/postgresqlTaskLifecycleTransaction.ts`. Its last production caller (the member
// replacement) moved to the shared implementation in RFC-359, so the file left the production tree; every production write
// path takes the same two primitives itself (`humanGatePersistenceParticipant.ts` `lockTask`, `nodeExecutionPersistence.ts`).
// The cases that use it prove what those paths rely on, on both engines: the lock precedes the body, the isolation level is
// not raised, a failing body rolls everything back, and a nested call joins the outer transaction. Why a row lock and not
// SERIALIZABLE: the measurements are in the header of `tests/rfc349-task-aggregate-transaction.test.ts`.
import { databaseSessionFor, engineOf } from '@/platform/persistence/databaseTransaction'
import type { PersistenceDb, PersistenceTx } from '@/platform/persistence/persistenceDb'
import { tablesOf } from '@/platform/persistence/sessionTables'

/** A task row that does not exist takes no lock: there is no aggregate to protect. */
export async function withTaskAggregateTransaction<T>(
  db: PersistenceDb,
  taskId: string,
  body: (tx: PersistenceTx) => Promise<T>,
): Promise<T> {
  return await databaseSessionFor(db).transaction(async (tx) => {
    const { tasks } = tablesOf(tx)
    await engineOf(tx).lockAggregateRoot(tx, tasks, tasks.id, taskId)
    return await body(tx)
  })
}
