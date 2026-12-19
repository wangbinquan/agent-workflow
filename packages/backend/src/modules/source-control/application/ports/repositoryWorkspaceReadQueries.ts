import type { WorkspacePresenceQueries } from './workspacePresence'
import type { WorkspaceRef } from '../../domain/workspaceRef'

/** Read references are interpreted only by the selected workspace implementation. */
export interface RepositoryWorkspaceReadQueries extends WorkspacePresenceQueries {
  /** RFC-726: `null` (unbound) is answered as the stored empty reference always was. */
  isGitWorkTree(workspaceRef: WorkspaceRef | null): boolean | Promise<boolean>
  gitDiffSnapshot(workspaceRef: WorkspaceRef, fromCommit: string): Promise<string>
  worktreeDiff(
    workspaceRef: WorkspaceRef,
    fromCommit: string,
  ): Promise<{ diff: string; truncated: boolean }>
  /** Derive the existing isolation reference without creating or restoring it (RFC-725: under the selection's own root).
   * RFC-726: the derived root is a reference this module mints; the persisted input stays the isolation family's (next step). */
  isolationRoot(input: {
    taskId: string
    nodeRunId: string
    persistedWorkspaceRef: string | null
  }): WorkspaceRef | Promise<WorkspaceRef>
}
