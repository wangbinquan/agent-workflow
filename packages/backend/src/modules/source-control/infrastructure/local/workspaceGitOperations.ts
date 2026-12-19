// RFC-725: the local implementation of the workspace git operations — today's functions, unchanged.
import { gitCommitExists } from '@/platform/workspace/local/gitQueries'
import type { WorkspaceGitOperations } from '../../application/ports/workspaceGitOperations'
import { rollbackToSnapshot, worktreeFilesChanged } from './gitRepository'

export function createLocalWorkspaceGitOperations(): WorkspaceGitOperations {
  return Object.freeze<WorkspaceGitOperations>({
    rollbackToSnapshot,
    filesChanged: worktreeFilesChanged,
    commitExists: gitCommitExists,
  })
}
