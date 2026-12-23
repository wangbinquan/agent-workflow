// RFC-735: how a test gives a task a pending intent. Production admits one inside the transaction that also moves the task
// (`submitTaskContinuation`, `submitCanonicalTaskExecutionIntent`); a test that starts from the admitted intent has no such
// transaction, so it gets one here.
import { ulid } from 'ulid'
import type {
  SubmitTaskContinuationInput,
  SubmitTaskExecutionIntentInput,
  SubmittedTaskExecutionIntent,
} from '@/modules/task-execution/application/ports/taskExecutionIntentPersistence'
import {
  submitCanonicalTaskExecutionIntent,
  submitTaskContinuation,
} from '@/modules/task-execution/infrastructure/taskContinuationAdmission'
import { databaseSessionFor } from '@/platform/persistence/databaseTransaction'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'

/** Admits a request whose lineage the test wrote itself. */
export function submitIntent(
  db: PersistenceDb,
  input: SubmitTaskExecutionIntentInput & { readonly intentId?: string; readonly now?: number },
): Promise<SubmittedTaskExecutionIntent> {
  const { intentId = ulid(), now = Date.now(), ...intent } = input
  return databaseSessionFor(db).serializable((tx) =>
    submitCanonicalTaskExecutionIntent(tx, intent, intentId, now),
  )
}

/** Admits a continuation whose lineage comes from the task row. */
export function submitContinuation(
  db: PersistenceDb,
  input: SubmitTaskContinuationInput,
): Promise<SubmittedTaskExecutionIntent> {
  return databaseSessionFor(db).serializable((tx) => submitTaskContinuation(tx, input))
}
