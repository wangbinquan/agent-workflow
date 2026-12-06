// RFC-359 W4-B5 —— 数字员工工作区持久化：一份实现，两个 provider 共用。
// RFC-664 (RFC-294 S17 batch 8): the rows are digital employee's (it owns the case workspace and round workspace state
// tables) and the repository's local path is source control's; both arrive bound from bootstrap. This file only joins
// them into the port the workspace use case takes, and reads no table.

import type {
  EmployeeCaseWorkspaceRows,
  EmployeeWorkspacePersistence,
} from '../application/ports/employeeWorkspacePersistence'
import type { RepositoryLocationRead } from '../application/ports/repositoryLocationRead'

export function createEmployeeWorkspacePersistence(
  rows: EmployeeCaseWorkspaceRows,
  repositories: RepositoryLocationRead,
): EmployeeWorkspacePersistence {
  return {
    workspace: (caseId) => rows.workspace(caseId),
    insertWorkspace: (row) => rows.insertWorkspace(row),
    repositoryLocalPath: (cachedRepoId) => repositories.localPath(cachedRepoId),
    latestRoundState: (roundId) => rows.latestRoundState(roundId),
    roundState: (roundId, attemptOrdinal) => rows.roundState(roundId, attemptOrdinal),
    insertRoundState: (row, conflict) => rows.insertRoundState(row, conflict),
    upsertRoundState: (row) => rows.upsertRoundState(row),
    updateRoundState: (input) => rows.updateRoundState(input),
  }
}
