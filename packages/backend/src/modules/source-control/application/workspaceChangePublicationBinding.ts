// RFC-475 — binds the workspace change publication (application/workspaceChangePublication.ts) to one selected workspace
// scope and the RFC-321 transport; the commit and sub-workspace binders are this module's own. RFC-725: moved verbatim
// from `composition/workspaceChangePublication.ts` (the public surface resolves to application code only).
import { publishWorkspaceChanges } from './workspaceChangePublication'
import { bindRepositoryCommitParticipant } from './repositoryCommitParticipant'
import type { RepositoryGitWorkspaceScope } from './ports/repositoryGitWorkspace'
import type {
  RepositoryPublicationLogger,
  WorkspaceChangePublicationParticipant,
  WorkspaceChangePublicationRequest,
} from './ports/workspaceChangePublication'
import type { RepositoryPublicationTransport } from '../public/types'
import { bindRepositoryGitSubworkspace } from './workspaceSelections'
import { requireRepositoryGitWorkspaceScope } from './workspacePorts'

export function bindWorkspaceChangePublication(input: {
  readonly workspace: RepositoryGitWorkspaceScope
  readonly transport: RepositoryPublicationTransport
  readonly log: RepositoryPublicationLogger
}): WorkspaceChangePublicationParticipant {
  requireRepositoryGitWorkspaceScope(input.workspace)
  const deps = Object.freeze({
    workspace: input.workspace,
    transport: input.transport,
    log: input.log,
    commits: bindRepositoryCommitParticipant,
    subworkspace: bindRepositoryGitSubworkspace,
  })
  return Object.freeze({
    publish: (request: WorkspaceChangePublicationRequest) => publishWorkspaceChanges(request, deps),
  })
}
