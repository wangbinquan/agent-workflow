// RFC-725 (RFC-294 W5 step two, upper half): the selection checks and binders other contexts call through
// `public/participants` / `public/queries`, moved verbatim from `composition/{workspaceUploads,repositoryGitWorkspaces,
// isolationWorkspaces,workspaceExcludeProfiles,repositoryWorkspaceReadQueries}.ts` so the public surface resolves to
// application code only. They check and bind the caller's selection; none performs IO. (The publication binder is
// `workspaceChangePublicationBinding.ts`, so a reader of these checks does not load the publication use case.)
import type { IsolationWorkspaceFactory } from './ports/isolationWorkspace'
import type { WorkspaceRef } from '../domain/workspaceRef'
import type {
  RepositoryGitWorkspaceBinding,
  RepositoryGitWorkspaceFactory,
  RepositoryGitWorkspaceScope,
} from './ports/repositoryGitWorkspace'
import type { RepositoryWorkspaceReadQueries } from './ports/repositoryWorkspaceReadQueries'
import type { WorkspaceUploadContentFactory } from './ports/workspaceUploadContent'
import type {
  WorkspaceExcludeParticipant,
  WorkspaceExcludeProfileFactory,
} from '../public/participants'
import {
  requireIsolationWorkspaceFactory,
  requireRepositoryGitWorkspaceFactory,
  requireRepositoryGitWorkspaceScope,
  requireRepositoryWorkspaceReadQueries,
  requireWorkspaceExcludeParticipant,
  requireWorkspaceUploadContentFactory,
} from './workspacePorts'

/** The caller's selection is required (RFC-527). Selection performs no IO. */
export function selectWorkspaceUploadContentFactory(
  selected: WorkspaceUploadContentFactory,
): WorkspaceUploadContentFactory {
  requireWorkspaceUploadContentFactory(selected)
  return selected
}

/** The caller's selection is required and kept whole; selection only checks it (RFC-527). */
export function selectRepositoryGitWorkspaceFactory(
  selected: RepositoryGitWorkspaceFactory,
): RepositoryGitWorkspaceFactory {
  requireRepositoryGitWorkspaceFactory(selected)
  return selected
}

export function bindRepositoryGitWorkspace(
  factory: RepositoryGitWorkspaceFactory,
  binding: RepositoryGitWorkspaceBinding,
): RepositoryGitWorkspaceScope {
  const scope = factory.bind(binding)
  requireRepositoryGitWorkspaceScope(scope)
  return scope
}

export function bindRepositoryGitSubworkspace(
  parent: RepositoryGitWorkspaceScope,
  relativePath: string,
): RepositoryGitWorkspaceScope {
  const scope = parent.subrepository(relativePath)
  requireRepositoryGitWorkspaceScope(scope)
  return scope
}

/** Selection performs no IO; the caller's selection is required and only checked (RFC-527). */
export function selectIsolationWorkspaceFactory(
  selected: IsolationWorkspaceFactory,
): IsolationWorkspaceFactory {
  requireIsolationWorkspaceFactory(selected)
  return selected
}

export function bindWorkspaceExcludeProfile(
  factory: WorkspaceExcludeProfileFactory,
  input: { readonly workspaceRef: WorkspaceRef },
): WorkspaceExcludeParticipant {
  const participant = factory.bind(input)
  requireWorkspaceExcludeParticipant(participant)
  return participant
}

/** The caller's selection is required (RFC-527); preserve its complete receiver. */
export function selectRepositoryWorkspaceReadQueries(
  selected: RepositoryWorkspaceReadQueries,
): RepositoryWorkspaceReadQueries {
  requireRepositoryWorkspaceReadQueries(selected)
  return selected
}
