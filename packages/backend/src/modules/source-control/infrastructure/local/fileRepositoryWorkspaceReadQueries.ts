import {
  isoKeyOf,
  isoWorktreePathFor,
} from '@/modules/source-control/infrastructure/local/isolationReferences'
import {
  gitDiffSnapshot,
  isGitWorkTree,
  worktreeDiff,
} from '@/modules/source-control/infrastructure/local/gitRepository'
import type { RepositoryWorkspaceReadQueries } from '../../application/ports/repositoryWorkspaceReadQueries'
import { createFileWorkspacePresenceQueries } from './fileWorkspacePresence'
import type { WorkspaceRef } from '../../domain/workspaceRef'

/** The existing native readers and isolation address rules remain the sole mechanism (RFC-725: under `appHome`). */
export function createFileRepositoryWorkspaceReadQueries(input: {
  readonly appHome: string
}): RepositoryWorkspaceReadQueries {
  const presence = createFileWorkspacePresenceQueries()
  return Object.freeze({
    exists: (workspaceRef: WorkspaceRef | null) => presence.exists(workspaceRef),
    // RFC-726: an unbound reference (`null`) is answered as the stored empty reference always was.
    isGitWorkTree: (workspaceRef: WorkspaceRef | null) => isGitWorkTree(workspaceRef ?? ''),
    gitDiffSnapshot,
    worktreeDiff,
    isolationRoot: (request: Parameters<RepositoryWorkspaceReadQueries['isolationRoot']>[0]) =>
      isoWorktreePathFor(
        input.appHome,
        request.taskId,
        isoKeyOf(request.persistedWorkspaceRef, request.nodeRunId),
        '',
      ) as WorkspaceRef,
  })
}
