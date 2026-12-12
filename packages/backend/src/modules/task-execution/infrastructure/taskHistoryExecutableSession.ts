// RFC-694 (RFC-294 S15 batch 9) — the task history executable check's statements on a transaction, the one
// implementation of the fragment (`TaskHistoryExecutableSession`, `application/ports/taskResume.ts`; the check itself is
// `application/taskHistoryExecutable.ts`), moved verbatim from `infrastructure/taskRecoveryOperations.ts` (HEAD c5d064a,
// `assertTaskHistoryExecutableInTx`). It is composed into the continuation admission session
// (`infrastructure/taskContinuationStore.ts`) and into RFC-681's task route command session
// (`infrastructure/taskRouteCommandSession.ts`). Each member is one HEAD call; it decides nothing.
import { and, eq, inArray } from 'drizzle-orm'
import type { HistoryRestrictionPort } from '@/platform/contracts/historyRestriction'
import type { PersistenceTx } from '@/platform/persistence/persistenceDb'
import { tablesOf } from '@/platform/persistence/sessionTables'
import type { TaskHistoryExecutableSession } from '../application/ports/taskResume'
import { createRunSelectionReader } from './runSelection/table/reader'

/** The history fragment on one transaction (the restriction provider bound, as HEAD's callers passed it). */
export function createTaskHistoryExecutableSession(
  tx: PersistenceTx,
  restrictions: HistoryRestrictionPort,
): TaskHistoryExecutableSession {
  return Object.freeze<TaskHistoryExecutableSession>({
    historyRestrictionsBound() {
      return Boolean(restrictions)
    },
    listSelectedRunIds(taskId) {
      const { nodeRunSelections } = tablesOf(tx)
      return tx
        .select({ id: nodeRunSelections.selectedRunId })
        .from(nodeRunSelections)
        .where(eq(nodeRunSelections.taskId, taskId))
    },
    listLeasedRunIds(taskId) {
      const { runtimeSessionLeases } = tablesOf(tx)
      return tx
        .select({ id: runtimeSessionLeases.leaseNodeRunId })
        .from(runtimeSessionLeases)
        .where(eq(runtimeSessionLeases.taskId, taskId))
    },
    taskRunHistory(taskId) {
      return createRunSelectionReader(tx).familyHistory(taskId, {})
    },
    checkHistoryRestrictions(request) {
      return restrictions.check(tx, request)
    },
    listRunRecordModes(taskId, nodeRunIds) {
      const { nodeRuns } = tablesOf(tx)
      return tx
        .select({ id: nodeRuns.id, recordMode: nodeRuns.recordMode })
        .from(nodeRuns)
        .where(and(eq(nodeRuns.taskId, taskId), inArray(nodeRuns.id, [...nodeRunIds])))
    },
  })
}
