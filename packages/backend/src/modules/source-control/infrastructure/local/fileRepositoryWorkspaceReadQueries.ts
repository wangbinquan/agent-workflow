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

/** The existing native readers and isolation address rules remain the sole mechanism (RFC-725: under `appHome`). */
export function createFileRepositoryWorkspaceReadQueries(input: {
  readonly appHome: string
}): RepositoryWorkspaceReadQueries {
  const presence = createFileWorkspacePresenceQueries()
  return Object.freeze({
    exists: (workspaceRef: string) => presence.exists(workspaceRef),
    isGitWorkTree,
    gitDiffSnapshot,
    worktreeDiff,
    isolationRoot: (request: Parameters<RepositoryWorkspaceReadQueries['isolationRoot']>[0]) =>
      isoWorktreePathFor(
        input.appHome,
        request.taskId,
        isoKeyOf(request.persistedWorkspaceRef, request.nodeRunId),
        '',
      ),
  })
}
