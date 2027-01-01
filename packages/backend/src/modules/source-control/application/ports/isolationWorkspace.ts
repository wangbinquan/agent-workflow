import type { MergeConflictEntry, MergeConflictManifest } from '../../domain/isolationConflict'
import type { RepositoryRef, WorkspaceRef } from '../../domain/workspaceRef'
import type { Logger } from '@/platform/logging/logger'

type Effect<T> = T | Promise<T>

/**
 * Only the selected adapter interprets workspace, repository and storage references. RFC-727: they are the module's
 * branded references (type-only; the values are the strings they always were). An unbound reference is `null` only where
 * one is handed back from storage (`recoverKey`, the restore input and `isolationRoot`'s persisted input).
 */
export interface IsolationCanonicalRepository {
  readonly repositoryRef: RepositoryRef | ''
  readonly workspaceRef: WorkspaceRef
  readonly mount: string
  readonly baseBranch: string
}

/** RFC-725: the storage root is the selected factory's own (the local one is built over its app home). */
export interface IsolationWorkspaceBinding {
  readonly taskId: string
  readonly repositories: readonly IsolationCanonicalRepository[]
  readonly generation?: string
}

export interface IsolationRepository {
  readonly repositoryRef: RepositoryRef | ''
  readonly canonicalRef: WorkspaceRef
  readonly workspaceRef: WorkspaceRef
  readonly mount: string
  readonly baseBranch: string
  readonly baseSnapshot: string
  readonly taskBaseHead: string
  forcedRelativePaths: string[]
  submoduleBases: Record<string, string>
  poolRefs: Record<string, string>
  pendingSubResolutions: string[]
}

/** This value carries everything needed after restart; no native handle is required. */
export interface IsolationWorkspace {
  readonly taskId: string
  readonly key: string
  readonly dbNodeRunId: string
  readonly isolationRef: WorkspaceRef
  readonly workspaceRef: WorkspaceRef
  readonly passthrough: boolean
  /** An already-started execution owns this retained scene; preparation must not rewind it. */
  readonly adoptedExecution?: boolean
  readonly repositories: IsolationRepository[]
}

export interface IsolationCreateInput {
  readonly key: string
  readonly dbNodeRunId: string
  readonly forcedContainerPaths?: string[]
  readonly submoduleMode?: 'auto' | 'always' | 'never'
  readonly submoduleJobs?: number
  readonly log?: Logger
}

export interface IsolationRestoreInput {
  readonly key: string
  readonly dbNodeRunId: string
  readonly workspaceRef?: WorkspaceRef | null
  readonly baseSnapshots: Record<string, string>
  readonly taskBaseHeads: Record<string, string>
  readonly forcedContainerPaths?: string[]
  readonly submodules?: Record<
    string,
    {
      readonly submoduleBases: Record<string, string>
      readonly poolRefs?: Record<string, string>
      readonly pendingSubResolutions?: string[]
    }
  >
}

export interface IsolationConflict {
  readonly mount: string
  readonly paths: string[]
  readonly mergedTree: string
  readonly rawConflictOutput: string
  readonly base: string
  readonly canonicalRef: WorkspaceRef
  readonly taskBaseHead: string
  readonly salvagedPaths: string[]
  readonly forcedRelativePaths: string[]
}

export interface IsolationCanonicalWriteWindow {
  run<T>(act: () => Promise<T>): Promise<T>
}

/** One complete receiver retained for one effective canonical scene. */
export interface IsolationWorkspaceScope {
  recoverKey(workspaceRef: WorkspaceRef | null, rowId: string): Effect<string>
  /** Until `signal` stops it, a hosted workspace may wait here for the process of an earlier service to end. */
  chooseGeneration(
    baseKey: string,
    log?: Logger,
    signal?: AbortSignal,
  ): Effect<{
    readonly key: string
    readonly generation: number
    readonly reclaimed: number
  }>
  create(input: IsolationCreateInput): Effect<IsolationWorkspace>
  restore(input: IsolationRestoreInput): Effect<IsolationWorkspace>
  head(workspaceRef: WorkspaceRef): Effect<{
    readonly stdout: string
    readonly stderr: string
    readonly exitCode: number
  }>
  submodulePresence(workspaceRef: WorkspaceRef): Effect<boolean>
  changedFiles(workspaceRef: WorkspaceRef, baseline: string): Effect<string[]>
  blobHashes(workspaceRef: WorkspaceRef, paths: string[]): Effect<Record<string, string>>
  snapshot(
    workspace: IsolationWorkspace,
    log?: Logger,
    extraForcedContainerPaths?: string[],
  ): Effect<{ readonly trees: Record<string, string>; readonly workspace: IsolationWorkspace }>
  merge(
    workspace: IsolationWorkspace,
    trees: Record<string, string>,
    log?: Logger,
    resolveSubConflict?: (conflict: IsolationConflict) => Promise<{ resolved: boolean }>,
  ): Effect<{
    readonly clean: boolean
    readonly conflicts: IsolationConflict[]
    readonly workspace: IsolationWorkspace
  }>
  /**
   * RFC-130 D19: a run goes on in the workspace of an earlier one. What the task has merged since is brought into it, and
   * its bases move along: all or nothing per repository. `left` names those that stay as they are, for the merge at the
   * end to settle. The caller holds the write lock of the task. As with `chooseGeneration`, a hosted workspace may wait
   * for the process of an earlier service, until `signal` stops it.
   */
  catchUp(
    workspace: IsolationWorkspace,
    log?: Logger,
    signal?: AbortSignal,
  ): Effect<{
    readonly workspace: IsolationWorkspace
    readonly left: readonly { readonly mount: string; readonly reason: string }[]
  }>
  undoShard(input: {
    readonly workspaceRef: WorkspaceRef
    readonly priorNodeCommit: string | undefined
    readonly priorBaseCommit: string | undefined
    readonly forcedRelativePaths?: string[]
    readonly log?: Logger
  }): Effect<boolean>
  /** Admission is decided by Task before its receipt fence; this is the admitted act. */
  discard(
    workspace: IsolationWorkspace,
    log?: Logger,
    writeWindow?: IsolationCanonicalWriteWindow,
    onProgress?: (partialFailures: number) => void,
  ): Effect<void | { readonly retained: true }>
  resolveConflict(
    conflict: IsolationConflict,
    input: {
      readonly containerRef: WorkspaceRef
      runAgent(
        prompt: string,
        workspaceRef: WorkspaceRef,
        manifest: MergeConflictManifest,
      ): Promise<void>
      readonly log?: Logger
      /** Ends a wait for the directory; an agent at work has this signal from its caller. */
      readonly signal?: AbortSignal
    },
  ): Effect<{
    readonly resolved: boolean
    readonly unresolved: MergeConflictEntry[]
  }>
  completeHumanConflict(
    workspace: IsolationWorkspace,
    trees: Record<string, string>,
    log?: Logger,
  ): Effect<{ readonly allResolved: boolean; readonly unresolvedRepos: string[] }>
}

export interface IsolationWorkspaceFactory {
  bind(binding: IsolationWorkspaceBinding): Effect<IsolationWorkspaceScope>
}
