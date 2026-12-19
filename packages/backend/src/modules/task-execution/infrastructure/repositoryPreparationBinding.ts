import type { SecretBox } from '@/platform/contracts/secretBox'
import type {
  PlannedRepo,
  PlannedDirectoryNode,
  GitCommitIdentity,
  TaskStartOptions,
} from '@agent-workflow/shared'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import type { RequestAuthority } from '@/modules/identity-access/public/participants'
import type {
  PublicRepositorySourceSealPort,
  RepositoryLaunchSnapshotInTx,
  RepositoryPreparationParticipant,
  RepositoryPreparationEffectCapability,
} from '@/modules/source-control/public/participants'
import type {
  SealedPublicRepositorySourceRef,
  FrozenRepositoryPreparationRef,
  RepositoryPreparationOperationRef,
  RepositoryLaunchSource,
} from '@/modules/source-control/public/types'
import type {
  MaterializedSpace,
  WorkspaceCleanupReport,
  WorkspaceCleanupHookEvent,
  PlannedSpaceLayout,
} from '../application/ports/preparedWorkspace'
import type { Logger } from '@/platform/logging/logger'
import type { TaskRepositorySourceColumns } from '@/platform/persistence/taskRepositorySurface'

/** What the reclaim reads of a task: its id and its requested repository source. */
export type StalePreparationTask = TaskRepositorySourceColumns & { readonly id: string }

/** Provider-private binding assembled by the root. Task retains its transaction and owner. */
export interface TaskRepositoryPreparationBinding {
  groupName(groupId: string): Promise<string>
  /**
   * RFC-725：延后准备重试前的残骸回收——`{appHome}/worktrees/*` 下该任务的残留工作树、候选镜像（单仓或组成员）里持锁的
   * `worktree prune`、陈旧的 ref 锁与 `agent-workflow/{taskId}` 前缀的分支（RFC-287 四/五轮门）。全部失败只记 warn，经
   * 调用方的 logger。原先 task-execution 自己扫目录、取镜像路径，经本绑定的组解析、prune 与锁回收三步完成。
   */
  reclaimStalePreparation(task: StalePreparationTask, log: Logger): Promise<void>
  /** Explicit compatibility for persisted Tasks created before RFC-363. */
  legacy: {
    reclaim(
      task: { id: string; cachedRepoId: string | null; repoGroupId: string | null },
      log: { warn(message: string, context: Readonly<Record<string, string>>): void },
    ): Promise<void>

    prepare(input: {
      task: TaskStartOptions
      taskId: string
      gitCommitIdentity: GitCommitIdentity | null
      signal?: AbortSignal
      secretBox?: SecretBox
      cloneTimeoutMs?: number
      workspaceCleanupHook?: (event: WorkspaceCleanupHookEvent) => void | Promise<void>
      loadFrozenSpaceLayout(sourceTaskId: string): Promise<PlannedSpaceLayout>
    }): Promise<MaterializedSpace>
    commit(space: MaterializedSpace): void
    cleanup(
      space: MaterializedSpace,
      hook?: (event: WorkspaceCleanupHookEvent) => void | Promise<void>,
    ): Promise<WorkspaceCleanupReport>
  }

  prepareScratch(input: {
    taskId: string
    gitCommitIdentity: GitCommitIdentity | null
    signal: AbortSignal
    assertCurrent(): Promise<void>
  }): Promise<MaterializedSpace>
  restoreScratch(
    taskId: string,
    artifactJson: string,
  ): MaterializedSpace | Promise<MaterializedSpace>
  cleanupScratch(input: {
    taskId: string
    assertCurrent(): Promise<void>
  }): Promise<WorkspaceCleanupReport>
  /** After a compensated launch preparation (the Task was never admitted):
   * release the platform workspace that preparation requested, if any. */
  releaseUnadmitted(taskId: string): Promise<void>

  readonly sourceSeal: PublicRepositorySourceSealPort
  sealedIdentity(reference: SealedPublicRepositorySourceRef): Promise<string>
  snapshot(input: { transaction: PersistenceDb; authority: RequestAuthority; now: number }): {
    frozenLayout(input: {
      readonly repos: readonly PlannedRepo[]
      readonly nodes: readonly PlannedDirectoryNode[]
    }): Promise<FrozenRepositoryPreparationRef>
    participant: RepositoryLaunchSnapshotInTx
    source(input: {
      cachedRepoId: string | null
      repoGroupId: string | null
      base: string
      sealedSource?: SealedPublicRepositorySourceRef
    }): Promise<RepositoryLaunchSource>
    plan(source: FrozenRepositoryPreparationRef): Promise<RepositoryPreparationOperationRef>
    close(): void
  }
  nextAttempt(input: {
    transaction: PersistenceDb
    operationRef: string
    now: number
  }): Promise<string>
  effect(input: {
    taskId: string
    operationRef: string
    workingBranch?: string
    gitCommitIdentity: GitCommitIdentity | null
    signal: AbortSignal
    assertCurrent(): Promise<void>
  }): Promise<{
    participant: RepositoryPreparationParticipant
    capability: RepositoryPreparationEffectCapability
    operation: RepositoryPreparationOperationRef
    source: FrozenRepositoryPreparationRef
    space(): Promise<MaterializedSpace>
    cleanup(): Promise<WorkspaceCleanupReport>
    close(): void
  }>
}
