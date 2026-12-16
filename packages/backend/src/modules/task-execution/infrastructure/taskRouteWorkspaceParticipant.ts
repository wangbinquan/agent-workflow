import type {
  IdempotentCommandContext,
  RequestAuthority,
} from '@/modules/identity-access/public/participants'
import type { SealedPublicRepositorySourceRef } from '@/modules/source-control/public/types'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { tablesOf } from '@/platform/persistence/sessionTables'
import {
  redactGitUrl,
  type GitCommitIdentity,
  type SpaceKind,
  type TaskStartOptions,
} from '@agent-workflow/shared'
import { eq } from 'drizzle-orm'
import {
  admitDeferredRepositoryPreparation,
  cleanupDurableRepositoryWorkspace,
  prepareDurableRepositoryWorkspace,
} from './durableRepositoryPreparation'
import { loadFrozenSpaceLayout } from './frozenWorkspaceLayout'
import { preparePreMaterializedRepository } from './preMaterializedRepositoryWorkspace'
import type { TaskRepositoryPreparationBinding } from './repositoryPreparationBinding'
import { prepareScratchWorkspace } from './scratchWorkspacePreparation'
import { taskReadColumns } from './taskRepositorySql'
export { loadFrozenSpaceLayout } from './frozenWorkspaceLayout'

import type { SecretBox } from '@/platform/contracts/secretBox'
import type { MaterializingSpaces } from '@/platform/workspace/materializingSpaces'
import type {
  MaterializedRepo,
  WorkspaceCleanupHookEvent,
  WorkspaceCleanupReport,
} from '../application/ports/preparedWorkspace'
import type {
  TaskRoutePreparedWorkspace,
  TaskRouteWorkspaceParticipant,
  TaskRouteWorkspaceRepository,
} from '../application/ports/taskRouteLaunch'

export interface TaskRouteWorkspaceDependencies {
  readonly sourceContexts: (authority: RequestAuthority, taskId: string) => IdempotentCommandContext
  readonly db: PersistenceDb
  readonly repositoryPreparation: TaskRepositoryPreparationBinding
  readonly appHome: string
  /** RFC-710: the host's materialization leases (the deployment profile builds them; the bundle hands them in). */
  readonly materializingSpaces: MaterializingSpaces
  readonly secretBox?: SecretBox
  readonly cloneTimeoutMs?: number
  readonly workspaceCleanupHook?: (event: WorkspaceCleanupHookEvent) => void | Promise<void>
}

export interface TaskWorkspacePreparation {
  readonly taskId: string
  readonly authority?: RequestAuthority
  readonly task: TaskStartOptions
  readonly gitCommitIdentity: GitCommitIdentity | null
  readonly sourceTerminationSignal?: AbortSignal
  /**
   * RFC-287 G7 / RFC-359 AC-1（plan §5hn 批次二 ①）—— **延后仓库准备**。
   *
   * 为 true 时不做任何克隆 / 抓取 / 建树，只交出一份**占位**工作区：任务行先落
   * `pending`，真正的物化由驱动认领后作为第 0 步推进（`repositoryPreparation` 步骤），
   * 失败转 `failed` 且 git 原文留在行上。调用方决定何时开：JSON body 启动与
   * 定时 / webhook 触发开，multipart（要把上传物写进工作树）与代理 / 工作组直启不开。
   *
   * 判据与 `services/task.ts` 的那份**逐条相同**（scratch / `sourceTaskId` 重放不延后），
   * 由本函数自己兜住——让两条路的语义没有第二个人可以写错。
   */
  readonly defer?: boolean
}

/** Provider-bound filesystem materializer shared by initial launch and durable
 * repository-preparation retry. Authorization remains at the calling use case. */
export interface TaskWorkspaceMaterializer {
  reclaimLegacyArtifacts(
    task: { id: string; cachedRepoId: string | null; repoGroupId: string | null },
    log: { warn(message: string, context: Readonly<Record<string, string>>): void },
  ): Promise<void>

  prepare(input: TaskWorkspacePreparation): Promise<TaskRoutePreparedWorkspace>
}

function persistedSpaceKind(kind: SpaceKind): TaskRoutePreparedWorkspace['spaceKind'] {
  if (kind === 'internal' || kind === 'inherited') {
    throw new Error(`postgresql-task-route-workspace-kind-invalid:${kind}`)
  }
  return kind
}

function repositoryProjection(
  repo: MaterializedRepo,
  workingBranch: string | null,
): TaskRouteWorkspaceRepository {
  return Object.freeze({
    repoIndex: repo.repoIndex,
    repoPath: repo.repoPath,
    repoUrl: repo.repoUrl === null ? null : redactGitUrl(repo.repoUrl),
    cachedRepoId: repo.cachedRepoId,
    baseBranch: repo.baseBranch,
    branch: repo.branch,
    workingBranch,
    baseCommit: repo.baseCommit,
    worktreePath: repo.worktreePath,
    worktreeDirName: repo.mountPath,
    mountPath: repo.mountPath,
    subdir: repo.subdir,
    readonly: repo.readonly,
    workspaceProfileVersion: repo.workspaceProfileVersion ?? null,
    workspaceProfileDigest: repo.workspaceProfileDigest ?? null,
    hasSubmodules: repo.hasSubmodules,
    submoduleInitOk: repo.submoduleInitOk,
    submoduleInitError: repo.submoduleInitError,
  })
}

/**
 * RFC-287 G7 的延后判据，与 `services/task.ts` 那份逐条对齐：
 *   · `scratch` —— 临时空间没有远端要克隆，延后零收益，而占位行必须先认领一个
 *     `spaceKind`，写 'remote' 对 scratch 就是错的；
 *   · `sourceTaskId` 重放 —— 占位行存不住来源（冻结布局在**源任务**的 `task_repos` 上），
 *     延后会造出一个必然点不动的「重试准备」按钮（RFC-287 四轮门用户拍板）。
 */
function deferralApplies(input: TaskWorkspacePreparation): boolean {
  if (input.defer !== true) return false
  if (input.task.scratch === true) return false
  if (typeof (input.task as { sourceTaskId?: unknown }).sourceTaskId === 'string') return false
  return true
}

/**
 * 占位工作区：没有任何目录被占用，因此 `commit` / `rollback` 都是空操作
 *（真正的租约在第 0 步物化成功后才产生）。
 *
 * **`cachedRepoId` 必须在这里就落定**——AC-11 的「重试准备仓库」要靠它重建来源，
 * 而 `tasks.repo_url` 是脱敏存的、驱动不了重跑。身份解析（canonical hash → 一行
 * `cached_repos` + URL 密封）是纯 DB 写、几毫秒，留在同步段；克隆才异步。
 * 同理 `baseBranch` 先存**请求里的 `ref`**：重试重建启动输入时它不在其中，
 * 不存下来就会静默落到镜像默认分支（用户选了 `release/2.1`，重试却在 `main` 上改代码）。
 */
async function prepareDeferredWorkspace(
  dependencies: TaskRouteWorkspaceDependencies,
  input: TaskWorkspacePreparation & { readonly authority: RequestAuthority },
): Promise<
  Omit<TaskRoutePreparedWorkspace, 'admit'> & {
    readonly sealedSource: SealedPublicRepositorySourceRef | null
  }
> {
  const task = input.task
  let cachedRepoId: string | null = null
  let sealedSource: SealedPublicRepositorySourceRef | null = null
  if (typeof task.repoUrl === 'string' && task.repoUrl.length > 0) {
    sealedSource = await dependencies.repositoryPreparation.sourceSeal.seal(
      dependencies.sourceContexts(input.authority, input.taskId),
      {
        kind: 'url',
        url: task.repoUrl,
        ...(task.ref === undefined ? {} : { requestedRef: task.ref }),
      },
    )
    cachedRepoId = await dependencies.repositoryPreparation.sealedIdentity(sealedSource)
  } else if (typeof task.cachedRepoId === 'string' && task.cachedRepoId.length > 0) {
    // 以 `cachedRepoId` 启动时它**本身就是身份**，直接落到占位行——漏掉这一支，
    // warm fetch 失败后点「重试准备」会撞 `repo-prep-source-unavailable`。
    cachedRepoId = task.cachedRepoId
  }
  const repoGroupId =
    typeof task.repoGroupId === 'string' && task.repoGroupId.length > 0 ? task.repoGroupId : null
  const repoGroupName =
    repoGroupId === null ? null : await dependencies.repositoryPreparation.groupName(repoGroupId)
  return Object.freeze({
    sealedSource,
    taskId: input.taskId,
    kind: 'single' as const,
    spaceKind: 'remote' as const,
    repoPath: '',
    // 脱敏由落行那一步统一做（`redactGitUrl(preparedWorkspace.repoUrl)`）；
    // 这里交原文，准备窗口内详情页才看得到自己在等哪个仓。
    repoUrl: typeof task.repoUrl === 'string' && task.repoUrl.length > 0 ? task.repoUrl : null,
    cachedRepoId,
    repoGroupId,
    repoGroupName,
    worktreePath: '',
    baseBranch: typeof task.ref === 'string' && task.ref.length > 0 ? task.ref : '',
    branch: '',
    baseCommit: null,
    // 「尚未物化」与「物化失败」不同：后者 `earlyError` 非空、行落 `failed`；
    // 本态为 null，行落 `pending`，等第 0 步。
    earlyError: null,
    repositories: [] as readonly TaskRouteWorkspaceRepository[],
    nodePaths: [] as readonly string[],
    commit: () => undefined,
    rollback: (): Promise<WorkspaceCleanupReport> =>
      Promise.resolve({ taskId: input.taskId, complete: true, failures: [] }),
  })
}

/** Production PostgreSQL route workspace owner. Filesystem materialization is
 * shared with SQLite, while every cached-repo/group/frozen-task read is bound
 * to the selected PostgreSQL participants. */
export function createTaskWorkspaceMaterializer(
  dependencies: TaskRouteWorkspaceDependencies,
): TaskWorkspaceMaterializer {
  return Object.freeze({
    reclaimLegacyArtifacts: dependencies.repositoryPreparation.legacy.reclaim,
    async prepare(input: TaskWorkspacePreparation) {
      if (deferralApplies(input)) {
        const authority = input.authority
        if (authority === undefined) throw new Error('deferred-launch-authority-missing')
        const workspace = await prepareDeferredWorkspace(dependencies, { ...input, authority })
        return Object.freeze({
          ...workspace,
          admit: (transaction: PersistenceDb) =>
            admitDeferredRepositoryPreparation({
              transaction,
              binding: dependencies.repositoryPreparation,
              authority,
              taskId: input.taskId,
              cachedRepoId: workspace.cachedRepoId,
              repoGroupId: workspace.repoGroupId,
              base: workspace.baseBranch,
              ...(workspace.sealedSource === null ? {} : { sealedSource: workspace.sealedSource }),
            }),
        })
      }
      const synchronous =
        input.authority !== undefined &&
        input.task.scratch !== true &&
        typeof (input.task as { sourceTaskId?: unknown }).sourceTaskId !== 'string'
          ? await prepareDeferredWorkspace(dependencies, { ...input, authority: input.authority })
          : null
      const sourceTaskId = input.task.sourceTaskId
      const artifact =
        input.task.scratch === true
          ? await prepareScratchWorkspace({
              db: dependencies.db,
              binding: dependencies.repositoryPreparation,
              appHome: dependencies.appHome,
              materializingSpaces: dependencies.materializingSpaces,
              taskId: input.taskId,
              gitCommitIdentity: input.gitCommitIdentity,
              signal: input.sourceTerminationSignal ?? new AbortController().signal,
            })
          : input.authority === undefined || (synchronous === null && sourceTaskId === undefined)
            ? null
            : await preparePreMaterializedRepository({
                db: dependencies.db,
                binding: dependencies.repositoryPreparation,
                authority: input.authority,
                taskId: input.taskId,
                appHome: dependencies.appHome,
                materializingSpaces: dependencies.materializingSpaces,
                cachedRepoId: synchronous?.cachedRepoId ?? null,
                repoGroupId: synchronous?.repoGroupId ?? null,
                base: synchronous?.baseBranch ?? '',
                ...(synchronous?.sealedSource == null
                  ? {}
                  : { sealedSource: synchronous.sealedSource }),
                ...(sourceTaskId === undefined ? {} : { sourceTaskId }),
                gitCommitIdentity: input.gitCommitIdentity,
                ...(input.task.workingBranch === undefined
                  ? {}
                  : { workingBranch: input.task.workingBranch }),
                signal: input.sourceTerminationSignal ?? new AbortController().signal,
              })
      const durable =
        artifact?.space ??
        (await prepareDurableRepositoryWorkspace({
          db: dependencies.db,
          binding: dependencies.repositoryPreparation,
          taskId: input.taskId,
          gitCommitIdentity: input.gitCommitIdentity,
          ...(input.task.workingBranch === undefined
            ? {}
            : { workingBranch: input.task.workingBranch }),
          signal: input.sourceTerminationSignal ?? new AbortController().signal,
        }))
      const space =
        durable ??
        (await dependencies.repositoryPreparation.legacy.prepare({
          task: input.task,
          taskId: input.taskId,
          ...(dependencies.secretBox === undefined ? {} : { secretBox: dependencies.secretBox }),
          ...(dependencies.cloneTimeoutMs === undefined
            ? {}
            : { cloneTimeoutMs: dependencies.cloneTimeoutMs }),
          ...(dependencies.workspaceCleanupHook === undefined
            ? {}
            : { workspaceCleanupHook: dependencies.workspaceCleanupHook }),
          gitCommitIdentity: input.gitCommitIdentity,
          loadFrozenSpaceLayout: (sourceTaskId) =>
            loadFrozenSpaceLayout(dependencies.db, sourceTaskId),
          ...(input.sourceTerminationSignal === undefined
            ? {}
            : { signal: input.sourceTerminationSignal }),
        }))
      const repositories = space.repos.map((repo) =>
        repositoryProjection(repo, input.task.workingBranch ?? null),
      )
      const head = repositories[0]
      const repoGroupId = input.task.repoGroupId ?? null
      const { tasks } = tablesOf(dependencies.db)
      const repoGroupName =
        repoGroupId === null
          ? null
          : synchronous !== null
            ? synchronous.repoGroupName
            : durable === null
              ? await dependencies.repositoryPreparation.groupName(repoGroupId)
              : ((
                  await dependencies.db
                    .select({ name: taskReadColumns(dependencies.db).repoGroupName })
                    .from(tasks)
                    .where(eq(tasks.id, input.taskId))
                )[0]?.name ?? null)
      return Object.freeze({
        taskId: space.taskId,
        kind: space.kind,
        spaceKind: persistedSpaceKind(space.spaceKind),
        repoPath: head?.repoPath ?? space.resolvedSources[0]?.repoPath ?? '',
        repoUrl:
          head?.repoUrl ??
          (space.resolvedSources[0]?.repoUrl === null ||
          space.resolvedSources[0]?.repoUrl === undefined
            ? null
            : redactGitUrl(space.resolvedSources[0].repoUrl)),
        cachedRepoId: head?.cachedRepoId ?? space.resolvedSources[0]?.cachedRepoId ?? null,
        repoGroupId,
        repoGroupName,
        worktreePath: space.worktreePath,
        baseBranch: head?.baseBranch ?? space.resolvedSources[0]?.baseBranch ?? '',
        branch: space.branch,
        baseCommit: space.baseCommit,
        earlyError: space.earlyError,
        repositories,
        nodePaths: [...space.nodePaths],
        admit:
          artifact === null
            ? async () => {
                throw new Error('legacy-workspace-cannot-admit-new-task')
              }
            : artifact.admit,
        commit: () => {
          dependencies.repositoryPreparation.legacy.commit(space)
          artifact?.commit()
        },
        rollback: async () => {
          if (artifact !== null) return artifact.rollback()
          const report =
            durable === null
              ? null
              : await cleanupDurableRepositoryWorkspace({
                  db: dependencies.db,
                  binding: dependencies.repositoryPreparation,
                  taskId: input.taskId,
                  gitCommitIdentity: input.gitCommitIdentity,
                  ...(input.task.workingBranch === undefined
                    ? {}
                    : { workingBranch: input.task.workingBranch }),
                  signal: input.sourceTerminationSignal ?? new AbortController().signal,
                })
          return (
            report ??
            dependencies.repositoryPreparation.legacy.cleanup(
              space,
              dependencies.workspaceCleanupHook,
            )
          )
        },
      })
    },
  })
}

/** Route-facing adapter. The exact admitted actor remains consumed by the
 * launch operation while filesystem materialization receives only closed data. */
export function createTaskRouteWorkspaceParticipant(
  dependencies: TaskRouteWorkspaceDependencies,
): TaskRouteWorkspaceParticipant {
  const materializer = createTaskWorkspaceMaterializer(dependencies)
  return Object.freeze({
    async prepare(
      input: Parameters<TaskRouteWorkspaceParticipant['prepare']>[0],
    ): Promise<TaskRoutePreparedWorkspace> {
      const workspace = await materializer.prepare({
        taskId: input.taskId,
        authority: input.authority,
        task: input.task,
        gitCommitIdentity: input.gitCommitIdentity,
        ...(input.defer === undefined ? {} : { defer: input.defer }),
        ...(input.sourceTerminationSignal === undefined
          ? {}
          : { sourceTerminationSignal: input.sourceTerminationSignal }),
      })
      return workspace
    },
  })
}
