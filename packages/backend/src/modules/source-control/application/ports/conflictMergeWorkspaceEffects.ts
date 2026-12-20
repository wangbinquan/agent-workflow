import type { RepositoryRef, WorkspaceRef } from '../../domain/workspaceRef'
import type { RepositoryGitOptions, RepositoryGitOutcome } from './repositoryGitWorkspace'

type Completion<T> = T | Promise<T>

/** One complete physical conflict-scene owner; references belong to its implementation. */
export interface ConflictMergeWorkspaceEffects {
  allocate(
    storageRootReference?: WorkspaceRef,
    baselineReference?: RepositoryRef,
  ): Completion<WorkspaceRef>
  cloneBaseline(
    workspaceReference: WorkspaceRef,
    baselineReference: RepositoryRef,
  ): Promise<RepositoryGitOutcome>
  run(
    workspaceReference: WorkspaceRef,
    args: readonly string[],
    options?: RepositoryGitOptions,
  ): Promise<RepositoryGitOutcome>
  installPlatformExclude(workspaceReference: WorkspaceRef): Completion<void>
  readConflictFile(
    workspaceReference: WorkspaceRef,
    relativePath: string,
  ): Completion<string | null>
  mergeHeadExists(workspaceReference: WorkspaceRef): Completion<boolean>
  discard(workspaceReference: WorkspaceRef): Completion<void>
}
