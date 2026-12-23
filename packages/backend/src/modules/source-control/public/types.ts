import type { RepositoryContentBaseline } from '@agent-workflow/shared'
import type { UploadLineageEntry } from '../domain/changeCandidate'
import type { DeliveryContextEnvelope } from '../domain/deliveryPolicy'
import type { RepositoryRef, WorkspaceRef } from '../domain/workspaceRef'
import type {
  DeriveChangeCandidateResult,
  StageCandidateTreeResult,
} from '../application/changeCandidate'
import type { CommitCandidateResult, PushCandidateResult } from '../application/deliverCandidate'
import type {
  FinishConflictMergeResult,
  InspectConflictMergeResult,
  PrepareConflictMergeResult,
} from '../application/conflictMerge'
import type { WorkspaceMaintenanceEffectsFilesystem } from '../application/ports/workspaceMaintenance'
import type { RepositoryPreparationEffectFactory } from '../application/ports/repositoryPreparationEffects'
import type { ScratchWorkspaceEffects } from '../application/ports/scratchWorkspaceEffects'
import type {
  RepositoryCredentialSubject,
  RepositoryPublicationReceipt,
} from '@agent-workflow/shared'

export interface WorkspaceExcludeProfileReceipt {
  version: 1
  digest: string
  directChildMounts: readonly string[]
}

export interface CommitExclusionReceipt {
  readonly policyDigest: string
  readonly excludedPaths: readonly string[]
}

export type PrepareRepositoryCommitResult =
  | {
      ok: true
      receipt: CommitExclusionReceipt
      /** The prepared index as a tree; absent from a task image released before it. */
      preparedTree?: string
    }
  | { ok: false; error: string }

export type RepositoryCommitPreviewResult =
  | { ok: true; diff: string; receipt: CommitExclusionReceipt }
  | { ok: false; error: string }

export type CommitPreparedResult =
  | { ok: true; commitSha: string }
  | { ok: false; reason: 'no-changes' }
  | { ok: false; reason: 'failed'; error: string }

// RFC-638: `OwnRepositoryCredentialSubject`, `RepositoryTransportCredentialErrorKind` and `RepositoryTransportCredentialError`
// moved into `domain/repositoryTransportCredential.ts` — their only reader outside the module was the legacy account
// push-credential route, which now lives in this module's inbound layer.

export type RepositoryPublicationSubject = RepositoryCredentialSubject

export interface RepositoryPublicationGitOptions {
  readonly env?: Record<string, string | undefined>
  readonly stdin?: string
  readonly timeoutMs?: number
  readonly signal?: AbortSignal
}

export interface RepositoryPublicationGitResult {
  readonly stdout: string
  readonly stderr: string
  readonly exitCode: number
}

export type OpenRepositoryPublicationSessionResult =
  | { readonly ok: true; readonly session: RepositoryPublicationSession }
  | {
      readonly ok: false
      readonly code:
        | 'code-host-push-credential-stale'
        | 'code-host-push-credential-unavailable'
        | 'repository-http-endpoint-unresolved'
        | 'repository-http-endpoint-untrusted'
      readonly detail: string
    }

export interface RepositoryPublicationSession {
  readonly endpointUrl: string
  readonly receipt: RepositoryPublicationReceipt
  runNetwork(
    repoPath: WorkspaceRef,
    args: readonly string[],
    options?: RepositoryPublicationGitOptions,
  ): Promise<RepositoryPublicationGitResult>
  close(): void | Promise<void>
}

export interface RepositoryPublicationTransport {
  open(input: {
    readonly subject: RepositoryPublicationSubject
    readonly remoteUrl: string
  }): Promise<OpenRepositoryPublicationSessionResult>
}

// RFC-362: declared contracts; production cutover remains W4-E1/W5.
declare const sealedPublicRepositorySourceRefBrand: unique symbol
export type SealedPublicRepositorySourceRef = string & {
  readonly [sealedPublicRepositorySourceRefBrand]: 'SealedPublicRepositorySourceRef'
}

declare const frozenRepositoryPreparationRefBrand: unique symbol
export type FrozenRepositoryPreparationRef = string & {
  readonly [frozenRepositoryPreparationRefBrand]: 'FrozenRepositoryPreparationRef'
}

declare const repositoryPreparationOperationRefBrand: unique symbol
export type RepositoryPreparationOperationRef = string & {
  readonly [repositoryPreparationOperationRefBrand]: 'RepositoryPreparationOperationRef'
}

declare const repositoryPreparationReceiptRefBrand: unique symbol
export type RepositoryPreparationReceiptRef = string & {
  readonly [repositoryPreparationReceiptRefBrand]: 'RepositoryPreparationReceiptRef'
}

declare const repositoryPreparationStopReceiptBrand: unique symbol
export type RepositoryPreparationStopReceipt = string & {
  readonly [repositoryPreparationStopReceiptBrand]: 'RepositoryPreparationStopReceipt'
}

declare const repositoryPreparationDiagnosticsRefBrand: unique symbol
export type RepositoryPreparationDiagnosticsRef = string & {
  readonly [repositoryPreparationDiagnosticsRefBrand]: 'RepositoryPreparationDiagnosticsRef'
}

declare const authorizedWorkspaceSnapshotRefBrand: unique symbol
export type AuthorizedWorkspaceSnapshotRef = string & {
  readonly [authorizedWorkspaceSnapshotRefBrand]: 'AuthorizedWorkspaceSnapshotRef'
}

export interface VersionedRepositoryRef {
  readonly id: string
  /** Content revision, not lastFetchedAt. No production revision store exists yet. */
  readonly revision: string
}
export interface VersionedRepositoryGroupRef {
  readonly id: string
  readonly version: number
}
export interface PublicRepositorySourceInput {
  readonly kind: 'url'
  readonly url: string
  readonly requestedRef?: string
}
export type RepositoryLaunchSource =
  | {
      readonly kind: 'repository'
      readonly repository: VersionedRepositoryRef
      readonly base: string
    }
  | { readonly kind: 'repository-group'; readonly group: VersionedRepositoryGroupRef }
  | { readonly kind: 'sealed-public-repository'; readonly source: SealedPublicRepositorySourceRef }
export type RepositoryPreparationSafeCode =
  | 'repository-unavailable'
  | 'preparation-failed'
  | 'replay-unavailable'
export type WorkspacePreparationExecutionOutcome =
  | { readonly kind: 'prepared'; readonly receipt: RepositoryPreparationReceiptRef }
  | {
      readonly kind: 'failed'
      readonly safeCode: RepositoryPreparationSafeCode
      readonly diagnostics: RepositoryPreparationDiagnosticsRef
    }
  | { readonly kind: 'stopped'; readonly receipt: RepositoryPreparationStopReceipt }
export interface WorkspaceListRequest {
  readonly relativeDirectory: string
  readonly page: { readonly offset: number }
  readonly maxEntries: number
}
export interface WorkspaceReadRequest {
  readonly relativeFile: string
  readonly offset: number
  readonly maxBytes: number
}
export interface WorkspaceEntryPage {
  readonly entries: readonly {
    readonly name: string
    readonly kind: 'file' | 'directory'
    readonly size: number | null
  }[]
  readonly nextOffset: number | null
  /** True only when the provider cannot expose the rest; nextOffset describes ordinary paging. */
  readonly truncated: boolean
}
export interface BoundedWorkspaceContent {
  readonly encoding: 'base64'
  readonly content: string
  readonly size: number
  readonly offset: number
  readonly nextOffset: number | null
  readonly oversized: boolean
}

/** The existing Git outcome, reused by neutral baseline effects. */
export type { RepositoryCandidateGitOutcome } from '../application/ports/repositoryCandidateEffects'

export type {
  WorkspaceUploadBinding,
  WorkspaceUploadContent,
  WorkspaceUploadContentFactory,
} from '../application/ports/workspaceUploadContent'

export type {
  IsolationWorkspace,
  IsolationWorkspaceBinding,
  IsolationWorkspaceFactory,
  IsolationWorkspaceScope,
  IsolationConflict,
  IsolationRestoreInput,
} from '../application/ports/isolationWorkspace'

export type {
  RepositoryGitOptions,
  RepositoryGitOutcome,
  RepositoryGitWorkspaceBinding,
  RepositoryGitWorkspaceFactory,
  RepositoryGitWorkspaceScope,
  SubmoduleEntry,
} from '../application/ports/repositoryGitWorkspace'

/** RFC-475 — the workspace change publication's closed contract (the caller supplies the message author, write lock and logger). */
export type {
  RepositoryPublicationLogFields,
  RepositoryPublicationLogger,
  WorkspaceChangeMessage,
  WorkspaceChangeMessageAuthor,
  WorkspaceChangeMessageContext,
  WorkspaceChangePublicationRequest,
  WorkspaceChangePublicationResult,
  WorkspaceChangeRepairContext,
  WorkspaceWriteLease,
  WorkspaceWriteLock,
} from '../application/ports/workspaceChangePublication'

export type {
  MergeConflictType,
  MergeConflictEntry,
  MergeConflictManifest,
} from '../domain/isolationConflict'

export type { ConflictMergeWorkspaceEffects } from '../application/ports/conflictMergeWorkspaceEffects'

/**
 * RFC-729 (RFC-294 W5 step three): the conflict merge participant bootstrap binds over the deployment's selected effects
 * (`bindConflictMergeParticipant`) and development automation consumes — the scene it prepares, inspects, finishes and
 * discards is a workspace reference, the baseline it clones a repository reference.
 */
export interface ConflictMergeParticipant {
  prepare(input: {
    readonly baselineRepoPath: RepositoryRef
    readonly sourceSha: string
    readonly targetSha: string
    readonly workspacesRoot?: WorkspaceRef
  }): Promise<PrepareConflictMergeResult>
  inspect(input: {
    readonly workspacePath: WorkspaceRef
    readonly conflictPaths: readonly string[]
    readonly validatedChangedPaths?: readonly string[]
  }): Promise<InspectConflictMergeResult>
  finish(input: {
    readonly workspacePath: WorkspaceRef
    readonly sourceSha: string
    readonly targetSha: string
    readonly conflictPaths: readonly string[]
    readonly validatedChangedPaths?: readonly string[]
    readonly missionId: string
  }): Promise<FinishConflictMergeResult>
  discard(input: { readonly workspacePath: WorkspaceRef }): void | Promise<void>
}

// RFC-724 (RFC-294 W5 step one): what the reclamation participant reads of a task workspace and its mounts.
export type {
  TaskWorkspaceReclamationMount,
  TaskWorkspaceReclamationTarget,
} from '../application/ports/workspaceMaintenance'

/** Complete content family for the maintenance Worker; a hosted worker must
 * not fall back to the service container's filesystem during cold recovery. RFC-724: one filesystem serves Source
 * Control's three phases and Task Execution's reclamation (`TaskWorkspaceReclamationParticipant`). */
export interface WorkspaceMaintenanceEffects {
  filesystem(
    isMaterializingTask: (taskId: string) => boolean,
  ): WorkspaceMaintenanceEffectsFilesystem
  readonly preparation: RepositoryPreparationEffectFactory
  readonly scratch: ScratchWorkspaceEffects
}

// RFC-578: the repository, cached-repository and repository-group operations (RFC-370 V17, RFC-451, RFC-447) left this
// entry point with their HTTP bindings, which now live in this module's inbound layer and read `application/ports`.
/** RFC-396: effect-free requests shared by employee types. Composition supplies
 * Git/process factories; callers cannot smuggle execution functions in a DTO. */
export interface EmployeeCaseWorkspaceParticipant {
  materialize(input: {
    readonly caseRoot: WorkspaceRef
    readonly baselineRepoPath: RepositoryRef
    readonly baselineSha: string
  }): Promise<{ readonly workspacePath: WorkspaceRef }>
  rematerialize(input: {
    readonly caseRoot: WorkspaceRef
    readonly baselineRepoPath: RepositoryRef
    readonly baselineSha: string
    readonly currentWorkspacePath: WorkspaceRef
  }): Promise<{ readonly workspacePath: WorkspaceRef }>
  fetchRemoteHead(input: {
    readonly baselineRepoPath: RepositoryRef
    readonly remoteUrl: string
    readonly branch: string
    readonly expectedHeadSha: string
    readonly publicationSubject?: RepositoryPublicationSubject
  }): Promise<
    | { readonly ok: true; readonly headSha: string }
    | {
        readonly ok: false
        readonly code: 'remote-head-moved'
        readonly expectedHeadSha: string
        readonly actualHeadSha: string
      }
  >
  checkpoint(input: {
    readonly workspacePath: WorkspaceRef
    readonly checkpointRoot: WorkspaceRef
  }): Promise<{ readonly checkpointDigest: string }>
  restore(input: {
    readonly caseRoot: WorkspaceRef
    readonly baselineRepoPath: RepositoryRef
    readonly baselineSha: string
    readonly checkpointRoot: WorkspaceRef
    readonly expectedCheckpointDigest: string
  }): Promise<{ readonly workspacePath: WorkspaceRef }>
  resolveBaseline(input: {
    readonly baselineRepoPath: RepositoryRef
    readonly preferredBranch: string | null
    readonly sourceBranch: string | null
    readonly allowUnborn?: boolean
  }): Promise<{
    readonly baselineSha: string
    readonly targetBranch: string
    readonly remoteHeadSha: string | null
    readonly contentBaseline?: RepositoryContentBaseline
  }>
  importCommit(input: {
    readonly baselineRepoPath: RepositoryRef
    readonly sourceRepoPath: WorkspaceRef
    readonly commitSha: string
  }): Promise<void>
}

export interface ChangeCandidateParticipant {
  derive(input: {
    readonly repositoryBaseline?: RepositoryContentBaseline
    readonly baselineRepoPath: RepositoryRef
    readonly baselineSha: string
    readonly overlayRoot: WorkspaceRef
    readonly excludePolicyDigest: string
    readonly agentOutcomeRef: string
    readonly protectedRoots?: readonly string[]
    readonly uploadPlan?: {
      readonly planDigest: string
      readonly entries: readonly UploadLineageEntry[]
    } | null
    readonly uploadsAlreadyPublished?: boolean
  }): Promise<DeriveChangeCandidateResult>
}

export interface CandidateUploadEntries {
  readonly entries: readonly {
    readonly targetPath: string
    readonly disposition: 'create' | 'replace' | 'already-present'
    readonly fileMode: 'regular' | 'executable'
  }[]
}

export interface CandidateDeliveryParticipant {
  stage(input: {
    readonly baselineRepoPath: RepositoryRef
    readonly baselineSha: string
    readonly overlayRoot: WorkspaceRef
    readonly uploadPlan?: CandidateUploadEntries | null
  }): Promise<StageCandidateTreeResult>
  commit(input: {
    readonly repositoryBaseline?: RepositoryContentBaseline
    readonly baselineRepoPath: RepositoryRef
    readonly baselineSha: string
    readonly overlayRoot: WorkspaceRef
    readonly expectedTreeOid: string
    readonly missionId: string
    readonly summarySource: string
    /** RFC-729: the platform-owned recovery hint the legacy employee path already passes (rendered into the message). */
    readonly contextEnvelope?: DeliveryContextEnvelope
    readonly uploadPlan?: CandidateUploadEntries | null
  }): Promise<CommitCandidateResult>
  push(input: {
    readonly repositoryBaseline?: RepositoryContentBaseline
    /** RFC-729: the repository the commit is pushed from — the cached repository, or a conflict scene (a clone). */
    readonly baselineRepoPath: RepositoryRef | WorkspaceRef
    readonly baselineSha: string
    readonly commitSha: string
    readonly remoteUrl: string
    readonly branch: string
    readonly expectedRemoteSha: string | null
    readonly expectedTreeOid: string
    readonly publicationSubject?: RepositoryPublicationSubject
  }): Promise<PushCandidateResult>
}

// RFC-726 (RFC-294 W5 step two, lower half, one): the opaque workspace and repository references and their codec.
export type { RepositoryRef, WorkspaceRef } from '../domain/workspaceRef'
// RFC-730 (RFC-294 W4-E5 step one): a bound content's snapshot identity and its opaque indexer target (minted only by the
// content adapters).
export type {
  WorkspaceContentSnapshotRef,
  WorkspaceIndexTarget,
} from '../domain/workspaceContentSnapshot'
export {
  boundWorkspaceRef,
  storedRepositoryRef,
  storedWorkspaceRef,
  workspaceRefFromStored,
  workspaceRefOrNull,
} from '../domain/workspaceRef'

// RFC-585: the node-isolation errors Task Execution's diagnostics recognise (declared in the domain).
export { IsoWorkspaceBlockedError, MergeAgentChildUnreapedError } from '../domain/isolationErrors'
