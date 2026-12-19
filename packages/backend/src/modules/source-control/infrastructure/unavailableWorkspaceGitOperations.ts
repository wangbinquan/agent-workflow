// RFC-725: the explicit refusal of the workspace git operations, for a realm whose daemon runs no git on workspaces —
// the hosted deployment (its service image carries no git; the local functions it bound before failed on every hosted
// reference) and the maintenance worker (it drives no task). Every operation throws a plain error, so a caller's
// outcome stays what it was: the zero-delta warning swallows it, a rollback reports it as `rollback-failed`, and the
// rollback pre-check propagates it.

import type { WorkspaceGitOperations } from '../application/ports/workspaceGitOperations'

export function createUnavailableWorkspaceGitOperations(realm: string): WorkspaceGitOperations {
  const refuse = (operation: string, workspaceRef: string): Promise<never> =>
    Promise.reject(
      new Error(
        `workspace git operation '${operation}' is not available in the ${realm} realm (workspace '${workspaceRef}')`,
      ),
    )
  return Object.freeze<WorkspaceGitOperations>({
    rollbackToSnapshot: (workspaceRef) => refuse('rollback', workspaceRef),
    filesChanged: (workspaceRef) => refuse('files-changed', workspaceRef),
    commitExists: (workspaceRef) => refuse('commit-exists', workspaceRef),
  })
}
