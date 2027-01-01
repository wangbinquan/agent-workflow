import type { IsoHandle, MergeBackConflict, MergeBackResult, DiscardLock } from './isolationHandle'
import type { Logger } from '@/platform/logging/logger'
import type {
  IsolationWorkspaceBinding,
  IsolationWorkspaceScope,
} from '@/modules/source-control/public/types'
import type { MergeStateLifecyclePersistence } from './mergeStateLifecyclePersistence'
import type { NodeExecutionPersistence } from './nodeExecutionPersistence'
import type { TaskArtifactPathQueries } from './taskArtifactPathQueries'
import type { TaskExecutionContextRef } from './taskExecutionTopology'
import type { NodeRunLifecyclePersistence, NodeRunMintInput } from './nodeRunLifecyclePersistence'
import type { RunSlot } from './runSelection'
import type { NodeRunMintGeneration } from '../nodeRunMintIdentity'

export type { Logger }
export type WriteSemLike = DiscardLock

/** The effect factory is bound by the caller to the existing persistence and owner context. */
export interface IsolationEffectRequest {
  readonly taskId: string
  readonly nodeRunId: string
  readonly kind: 'isolation-create' | 'isolation-merge' | 'workspace-cleanup'
  readonly stableActionOrdinal: string
  readonly candidateId: string
  readonly request: unknown
  readonly resourceKeys: readonly string[]
}
export interface IsolationEffectObserver {
  beforeAct(): Promise<void>
  succeed(receipt?: Readonly<Record<string, unknown>>): Promise<void>
  fail(error: unknown, receipt?: Readonly<Record<string, unknown>>): Promise<void>
}
export type IsolationEffectFactory = (
  input: IsolationEffectRequest,
) => IsolationEffectObserver | undefined

export interface ExecutionIsolationScope {
  /** What the workspace is bound to: every isolated worktree is made for each of them. */
  readonly repositories: IsolationWorkspaceBinding['repositories']
  chooseGeneration: IsolationWorkspaceScope['chooseGeneration']
  create(input: Parameters<IsolationWorkspaceScope['create']>[0]): Promise<IsoHandle>
}
export interface ExecutionIsolationWorkspace {
  acquire(): Promise<ExecutionIsolationScope>
  /** RFC-413: `forcedPaths` is the wrapper-final re-aggregated roster (the implementation always accepted it). */
  snapshotIsolatedWorkspace(
    handle: IsoHandle,
    log?: Logger,
    forcedPaths?: string[],
  ): Promise<Record<string, string>>
  mergeIsolatedWorkspace(
    handle: IsoHandle,
    trees: Record<string, string>,
    log?: Logger,
    resolveSubConflict?: (conflict: MergeBackConflict) => Promise<{ resolved: boolean }>,
  ): Promise<MergeBackResult>
  /**
   * RFC-130 D19: brings what the task has merged since into the folder that a run takes over from an earlier one. `left`:
   * the repositories that stay as they are, with their old base.
   */
  catchUpIsolatedWorkspace(
    handle: IsoHandle,
    log?: Logger,
    signal?: AbortSignal,
  ): Promise<{
    readonly handle: IsoHandle
    readonly left: readonly { readonly mount: string; readonly reason: string }[]
  }>
  repoRelForcedPaths(paths: readonly string[], mountPath: string): string[]
}
/** How merging a run's isolated work back into its canonical worktree ended. */
export interface MergeSettleOutcome {
  /**
   * `interrupted`: the daemon stopped while a merge agent was at work. The row stays `pending-merge`, as after a crash,
   * and the next start merges again from the pinned trees.
   *
   * `held-up`: nothing was merged. An earlier operation of the drive broke off, and the folder is locked until the drive
   * has ended. The row stays `pending-merge` as well, and the next drive merges it.
   */
  readonly kind: 'merged' | 'conflict-human' | 'interrupted' | 'held-up'
  /** What is in conflict (conflict-human), or why it could not begin (held-up). */
  readonly detail?: string
}
export interface IsolatedAgentRunBinding {
  readonly workspace: ExecutionIsolationWorkspace
  readonly artifactPaths: Pick<TaskArtifactPathQueries, 'forcedPaths'>
  readonly mergeStates: Pick<MergeStateLifecyclePersistence, 'transition' | 'tryTransition'>
  readonly nodeExecution: Pick<NodeExecutionPersistence, 'patch'>
  readonly createLocalEffectAttemptObserver: IsolationEffectFactory
  readonly executionContext?: TaskExecutionContextRef
  /** Stops with the drive: opening a workspace may wait for the process of an earlier service to end. */
  readonly signal?: AbortSignal
}
export interface IsolationCleanupBinding {
  /** The caller preserves the original provider participation predicate and lookup timing. */
  cleanupEffectFactory(taskId: string): IsolationEffectFactory | undefined
  discardIsolatedWorkspace(
    handle: IsoHandle,
    log?: Logger,
    writeSem?: DiscardLock,
    onProgress?: (partialFailures: number) => void,
  ): Promise<void | { readonly retained: true }>
}

type WithoutContext<T> = Omit<T, 'executionContext'>
export interface NodeRunLedger {
  executionContextInput(): { readonly executionContext?: TaskExecutionContextRef }
  mintNodeRun(
    input: WithoutContext<Parameters<NodeRunLifecyclePersistence['mint']>[0]>,
  ): Promise<string>
  setNodeRunStatus(
    input: WithoutContext<Parameters<NodeRunLifecyclePersistence['set']>[0]>,
  ): ReturnType<NodeRunLifecyclePersistence['set']>
  transitionNodeRunStatus(
    input: WithoutContext<Parameters<NodeRunLifecyclePersistence['transition']>[0]>,
  ): ReturnType<NodeRunLifecyclePersistence['transition']>
  loadEnvelopeNonce(nodeRunId: string): Promise<string>
}

export interface NodeRunIdentityFactory {
  nodeRunMintIdentityForSlot(
    slot: RunSlot,
    generation: NodeRunMintGeneration,
  ): Pick<
    NodeRunMintInput,
    'role' | 'syntheticKind' | 'slot' | 'executionGeneration' | 'envelopeNonce'
  >
}
