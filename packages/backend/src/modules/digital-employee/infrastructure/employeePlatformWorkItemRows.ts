// RFC-664 (RFC-294 S17 batch 8) — the platform work item rows (approval sagas, change candidates and the case workspace's
// published head), read and written by their owner.
//
// Digital Employee owns `employee_approval_sagas`, `employee_change_candidates`, `employee_case_workspaces` and
// `employee_round_workspace_states`; the statements moved here verbatim from development-automation's platform work item
// persistence (RFC-359 W4-D13: one implementation for both providers). `prepareApprovalSaga`'s idempotency stays on
// `employee_approval_sagas_idempotency_unique` (onConflictDoNothing, then the read-back in the same transaction);
// `publishCandidateAndWorkspace` updates both tables in one transaction. Development automation keeps its
// `EmployeePlatformWorkItemPersistence` port (its current workspace adds the repository's local path from source control);
// bootstrap binds this factory on the root handle.
import { tablesOf, type PersistenceTables } from '@/platform/persistence/sessionTables'
import { desc, eq } from 'drizzle-orm'

import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { databaseSessionFor, queueAfterCommit } from '@/platform/persistence/databaseTransaction'
import {
  NO_PROCESS_FACT_CHANGES,
  type ProcessFactChangeSink,
} from '@/platform/contracts/processFactChanges'

type ApprovalSagaRow = PersistenceTables['employeeApprovalSagas']['$inferSelect']
type ApprovalSagaInsert = PersistenceTables['employeeApprovalSagas']['$inferInsert']
type ChangeCandidateRow = PersistenceTables['employeeChangeCandidates']['$inferSelect']

export function createEmployeePlatformWorkItemRows(
  db: PersistenceDb,
  /**
   * RFC-633 §2.3 / D7: told after an approval saga of a case was submitted or observed — the
   * case's approval facts carry no event. Absent: nobody listens.
   */
  processFactChanges: ProcessFactChangeSink = NO_PROCESS_FACT_CHANGES,
) {
  const session = databaseSessionFor(db)
  const approvalsChanged = (rows: readonly { readonly caseId: string }[]): void => {
    if (rows.length === 0 || processFactChanges === NO_PROCESS_FACT_CHANGES) return
    const caseIds = [...new Set(rows.map((row) => row.caseId))]
    queueAfterCommit(db, () => processFactChanges.changed({ caseIds }))
  }
  return {
    async prepareApprovalSaga(input: ApprovalSagaInsert): Promise<ApprovalSagaRow | null> {
      return await session.transaction(async (tx) => {
        const { employeeApprovalSagas } = tablesOf(tx)
        await tx
          .insert(employeeApprovalSagas)
          .values(input)
          .onConflictDoNothing({ target: employeeApprovalSagas.idempotencyKey })
        const row = (
          await tx
            .select()
            .from(employeeApprovalSagas)
            .where(eq(employeeApprovalSagas.idempotencyKey, input.idempotencyKey))
            .limit(1)
        )[0]
        return row === undefined ? null : row
      })
    },
    async approvalSaga(idempotencyKey: string): Promise<ApprovalSagaRow | null> {
      const { employeeApprovalSagas } = tablesOf(db)
      const row = (
        await db
          .select()
          .from(employeeApprovalSagas)
          .where(eq(employeeApprovalSagas.idempotencyKey, idempotencyKey))
          .limit(1)
      )[0]
      return row === undefined ? null : row
    },
    async recordApprovalSubmission(input: {
      readonly idempotencyKey: string
      readonly correlationRef: string
      readonly externalRequestRef: string
      readonly submittedRevision: string
      readonly submittedAt: string
      readonly updatedAt: number
    }): Promise<void> {
      const { employeeApprovalSagas } = tablesOf(db)
      const submitted = await db
        .update(employeeApprovalSagas)
        .set({
          correlationRef: input.correlationRef,
          externalRequestRef: input.externalRequestRef,
          submittedRevision: input.submittedRevision,
          submittedAt: input.submittedAt,
          latestStatus: 'pending',
          updatedAt: input.updatedAt,
        })
        .where(eq(employeeApprovalSagas.idempotencyKey, input.idempotencyKey))
        .returning({ caseId: employeeApprovalSagas.caseId })
      approvalsChanged(submitted)
    },
    async recordApprovalObservation(input: {
      readonly idempotencyKey: string
      readonly latestStatus: Exclude<ApprovalSagaRow['latestStatus'], 'prepared'>
      readonly observedRevision: string | null
      readonly evidenceRef: string | null
      readonly observedAt: string
      readonly updatedAt: number
    }): Promise<void> {
      const { employeeApprovalSagas } = tablesOf(db)
      const observed = await db
        .update(employeeApprovalSagas)
        .set({
          latestStatus: input.latestStatus,
          observedRevision: input.observedRevision,
          evidenceRef: input.evidenceRef,
          observedAt: input.observedAt,
          updatedAt: input.updatedAt,
        })
        .where(eq(employeeApprovalSagas.idempotencyKey, input.idempotencyKey))
        .returning({ caseId: employeeApprovalSagas.caseId })
      approvalsChanged(observed)
    },
    async insertCandidate(input: {
      readonly candidateRef: string
      readonly caseId: string
      readonly roundId: string
      readonly baselineSha: string
      readonly treeOid: string
      readonly receiptJson: string
      readonly summarySource: string
      readonly createdAt: number
      readonly updatedAt: number
    }): Promise<void> {
      const { employeeChangeCandidates } = tablesOf(db)
      await db
        .insert(employeeChangeCandidates)
        .values({
          ...input,
          state: 'prepared',
          commitSha: null,
          pushReceiptJson: null,
        })
        .onConflictDoNothing()
    },
    async candidate(candidateRef: string): Promise<ChangeCandidateRow | null> {
      const { employeeChangeCandidates } = tablesOf(db)
      const row = (
        await db
          .select()
          .from(employeeChangeCandidates)
          .where(eq(employeeChangeCandidates.candidateRef, candidateRef))
          .limit(1)
      )[0]
      return row === undefined ? null : row
    },
    async recordCandidateCommit(input: {
      readonly candidateRef: string
      readonly commitSha: string
      readonly updatedAt: number
    }): Promise<void> {
      const { employeeChangeCandidates } = tablesOf(db)
      await db
        .update(employeeChangeCandidates)
        .set({ state: 'committed', commitSha: input.commitSha, updatedAt: input.updatedAt })
        .where(eq(employeeChangeCandidates.candidateRef, input.candidateRef))
    },
    async publishCandidateAndWorkspace(input: {
      readonly candidateRef: string
      readonly caseId: string
      readonly commitSha: string
      readonly pushReceiptJson: string
      readonly updatedAt: number
    }): Promise<void> {
      await session.transaction(async (tx) => {
        const { employeeChangeCandidates, employeeCaseWorkspaces } = tablesOf(tx)
        await tx
          .update(employeeChangeCandidates)
          .set({
            state: 'published',
            commitSha: input.commitSha,
            pushReceiptJson: input.pushReceiptJson,
            updatedAt: input.updatedAt,
          })
          .where(eq(employeeChangeCandidates.candidateRef, input.candidateRef))
        await tx
          .update(employeeCaseWorkspaces)
          .set({
            baselineSha: input.commitSha,
            remoteHeadSha: input.commitSha,
            state: 'published',
            updatedAt: input.updatedAt,
          })
          .where(eq(employeeCaseWorkspaces.caseId, input.caseId))
      })
    },
    async updateWorkspaceHead(input: {
      readonly caseId: string
      readonly baselineSha: string
      readonly remoteHeadSha: string
      readonly updatedAt: number
    }): Promise<void> {
      const { employeeCaseWorkspaces } = tablesOf(db)
      await db
        .update(employeeCaseWorkspaces)
        .set({
          baselineSha: input.baselineSha,
          remoteHeadSha: input.remoteHeadSha,
          state: 'published',
          updatedAt: input.updatedAt,
        })
        .where(eq(employeeCaseWorkspaces.caseId, input.caseId))
    },
    async latestRoundValidation(roundId: string): Promise<string | null> {
      const { employeeRoundWorkspaceStates } = tablesOf(db)
      const row = (
        await db
          .select({ validationJson: employeeRoundWorkspaceStates.validationJson })
          .from(employeeRoundWorkspaceStates)
          .where(eq(employeeRoundWorkspaceStates.roundId, roundId))
          .orderBy(desc(employeeRoundWorkspaceStates.attemptOrdinal))
          .limit(1)
      )[0]
      return row?.validationJson ?? null
    },
  }
}
