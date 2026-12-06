// RFC-664 (RFC-294 S17 batch 8) — the case workspace and round workspace state rows, read and written by their owner.
//
// Digital Employee owns `employee_case_workspaces` and `employee_round_workspace_states`; the statements moved here verbatim
// from development-automation's workspace persistence (RFC-359 W4-B5: one implementation for both providers). Development
// automation keeps its `EmployeeWorkspacePersistence` port and adds the repository's local path from source control;
// bootstrap binds this factory on the root handle.
import { insertOne } from '@/platform/persistence/singleInsert'
import { tablesOf, type PersistenceTables } from '@/platform/persistence/sessionTables'
import { and, desc, eq } from 'drizzle-orm'

import type { PersistenceDb } from '@/platform/persistence/persistenceDb'

type CaseWorkspaceRow = PersistenceTables['employeeCaseWorkspaces']['$inferSelect']
type RoundWorkspaceStateRow = PersistenceTables['employeeRoundWorkspaceStates']['$inferSelect']

export function createEmployeeCaseWorkspaceRows(db: PersistenceDb) {
  return {
    async workspace(caseId: string): Promise<CaseWorkspaceRow | null> {
      const { employeeCaseWorkspaces } = tablesOf(db)
      const row = (
        await db
          .select()
          .from(employeeCaseWorkspaces)
          .where(eq(employeeCaseWorkspaces.caseId, caseId))
          .limit(1)
      )[0]
      return row === undefined ? null : row
    },
    async insertWorkspace(row: CaseWorkspaceRow): Promise<void> {
      const { employeeCaseWorkspaces } = tablesOf(db)
      await insertOne(db, employeeCaseWorkspaces, row)
    },
    async latestRoundState(roundId: string): Promise<RoundWorkspaceStateRow | null> {
      const { employeeRoundWorkspaceStates } = tablesOf(db)
      const row = (
        await db
          .select()
          .from(employeeRoundWorkspaceStates)
          .where(eq(employeeRoundWorkspaceStates.roundId, roundId))
          .orderBy(desc(employeeRoundWorkspaceStates.attemptOrdinal))
          .limit(1)
      )[0]
      return row === undefined ? null : row
    },
    async roundState(
      roundId: string,
      attemptOrdinal: number,
    ): Promise<RoundWorkspaceStateRow | null> {
      const { employeeRoundWorkspaceStates } = tablesOf(db)
      const row = (
        await db
          .select()
          .from(employeeRoundWorkspaceStates)
          .where(
            and(
              eq(employeeRoundWorkspaceStates.roundId, roundId),
              eq(employeeRoundWorkspaceStates.attemptOrdinal, attemptOrdinal),
            ),
          )
          .limit(1)
      )[0]
      return row === undefined ? null : row
    },
    async insertRoundState(
      row: RoundWorkspaceStateRow,
      conflict: 'error' | 'ignore',
    ): Promise<void> {
      const { employeeRoundWorkspaceStates } = tablesOf(db)
      const statement = db.insert(employeeRoundWorkspaceStates).values(row)
      if (conflict === 'ignore') await statement.onConflictDoNothing()
      else await statement
    },
    async upsertRoundState(row: RoundWorkspaceStateRow): Promise<void> {
      const { employeeRoundWorkspaceStates } = tablesOf(db)
      await db
        .insert(employeeRoundWorkspaceStates)
        .values(row)
        .onConflictDoUpdate({
          target: [
            employeeRoundWorkspaceStates.roundId,
            employeeRoundWorkspaceStates.attemptOrdinal,
          ],
          set: {
            caseId: row.caseId,
            baselineSha: row.baselineSha,
            preStateJson: row.preStateJson,
            checkpointDigest: row.checkpointDigest,
            validationJson: row.validationJson,
            updatedAt: row.updatedAt,
          },
        })
    },
    async updateRoundState(input: {
      readonly roundId: string
      readonly attemptOrdinal: number
      readonly patch: Partial<
        Pick<RoundWorkspaceStateRow, 'preStateJson' | 'validationJson' | 'updatedAt'>
      >
    }): Promise<void> {
      const { employeeRoundWorkspaceStates } = tablesOf(db)
      await db
        .update(employeeRoundWorkspaceStates)
        .set(input.patch)
        .where(
          and(
            eq(employeeRoundWorkspaceStates.roundId, input.roundId),
            eq(employeeRoundWorkspaceStates.attemptOrdinal, input.attemptOrdinal),
          ),
        )
    },
  }
}
