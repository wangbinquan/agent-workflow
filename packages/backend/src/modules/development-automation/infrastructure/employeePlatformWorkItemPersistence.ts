// RFC-359 W4-D13 —— 数字员工平台工作项（审批 saga / change candidate / case workspace）的持久化：一份实现，两个 provider 共用。
// RFC-664 (RFC-294 S17 batch 8): the rows are digital employee's (it owns the four tables; `prepareApprovalSaga`'s
// idempotent insert and read-back and `publishCandidateAndWorkspace`'s two updates keep their transactions there, and the
// approval writes still tell the "facts changed" sink) and the repository's local path is source control's; both arrive
// bound from bootstrap. This file only joins them into the port the platform work items take, and reads no table.

import type {
  DevelopmentEmployeeStorePorts,
  EmployeePlatformWorkItemPersistence,
} from '../application/ports/employeePlatformWorkItemPersistence'

export function createEmployeePlatformWorkItemPersistence(
  stores: DevelopmentEmployeeStorePorts,
): EmployeePlatformWorkItemPersistence {
  const rows = stores.platformWorkItems
  return {
    // The case's workspace row (digital employee), then its repository's local checkout (source control) — the same two
    // statements in the same order; no workspace, or no repository, answers null.
    async currentWorkspace(caseId) {
      const row = await stores.caseWorkspaces.workspace(caseId)
      if (row === null) return null
      const repositoryLocalPath = await stores.repositories.localPath(row.cachedRepoId)
      return repositoryLocalPath === null ? null : { row, repositoryLocalPath }
    },
    prepareApprovalSaga: (input) => rows.prepareApprovalSaga(input),
    approvalSaga: (idempotencyKey) => rows.approvalSaga(idempotencyKey),
    recordApprovalSubmission: (input) => rows.recordApprovalSubmission(input),
    recordApprovalObservation: (input) => rows.recordApprovalObservation(input),
    insertCandidate: (input) => rows.insertCandidate(input),
    candidate: (candidateRef) => rows.candidate(candidateRef),
    recordCandidateCommit: (input) => rows.recordCandidateCommit(input),
    publishCandidateAndWorkspace: (input) => rows.publishCandidateAndWorkspace(input),
    updateWorkspaceHead: (input) => rows.updateWorkspaceHead(input),
    latestRoundValidation: (roundId) => rows.latestRoundValidation(roundId),
  }
}
