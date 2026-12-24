/** RFC-362 contracts. RFC-363 binds content queries; launch/effect cutover is in progress. */
import type {
  IdempotentCommandContext,
  RequestAuthority,
} from '../../../identity-access/public/participants'
import type {
  SealedPublicRepositorySourceRef,
  FrozenRepositoryPreparationRef,
  RepositoryPreparationOperationRef,
  AuthorizedWorkspaceSnapshotRef,
} from '../../domain/repositoryLaunchRef'
import type {
  PublicRepositorySourceInput,
  RepositoryLaunchSource,
  WorkspacePreparationExecutionOutcome,
  WorkspaceListRequest,
  WorkspaceReadRequest,
  WorkspaceEntryPage,
  BoundedWorkspaceContent,
} from '../../public/types'

declare const repositoryLaunchSnapshotBrand: unique symbol
declare const repositoryPreparationEffectBrand: unique symbol
export interface RepositoryLaunchSnapshotInTx {
  readonly [repositoryLaunchSnapshotBrand]: 'repository-launch-live-scope'
  resolveAuthorized(
    authority: RequestAuthority,
    source: RepositoryLaunchSource,
  ): Promise<FrozenRepositoryPreparationRef>
}
export interface RepositoryPreparationEffectCapability {
  readonly [repositoryPreparationEffectBrand]: 'repository-preparation-effect'
}
export interface PublicRepositorySourceSealPort {
  seal(
    context: IdempotentCommandContext,
    input: PublicRepositorySourceInput,
  ): Promise<SealedPublicRepositorySourceRef>
}
export interface RepositoryPreparationParticipant {
  prepare(
    capability: RepositoryPreparationEffectCapability,
    operation: RepositoryPreparationOperationRef,
    source: FrozenRepositoryPreparationRef,
  ): Promise<WorkspacePreparationExecutionOutcome>
}
export interface WorkspaceContentParticipant {
  list(
    snapshot: AuthorizedWorkspaceSnapshotRef,
    request: WorkspaceListRequest,
  ): Promise<WorkspaceEntryPage>
  read(
    snapshot: AuthorizedWorkspaceSnapshotRef,
    request: WorkspaceReadRequest,
  ): Promise<BoundedWorkspaceContent>
}
