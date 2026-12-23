// RFC-395 II-pre：改接生产启动 / 读取路径，保留原断言意图。
// Test-only binding to the real SC mechanisms; no production service facade.
import { composeRepositoryWorkspacePorts } from '@/bootstrap/repositoryWorkspacePorts'
import type { StartTask } from '@agent-workflow/shared'
import type { TestTaskLaunchOptions } from './productionTaskLaunch'
import { Paths } from '@/platform/configuration/installationPaths'
import { composeRepositoryWorkspaceStore as composeSqliteRepositoryWorkspaceStore } from '@/modules/source-control/infrastructure/repositoryWorkspaceStore'
import { loadFrozenSpaceLayout } from '@/modules/task-execution/infrastructure/frozenWorkspaceLayout'
import { createMaterializingSpaces } from '@/platform/workspace/materializingSpaces'
import {
  materializeSpaceWithProvider,
  resolveRepoSourceSingleWithProvider,
  type MaterializedSpace,
  type RepoSourceSpec,
} from '@/modules/source-control/infrastructure/workspaceMaterializer'
import type { ResolvedRepoSource } from '@/modules/source-control/application/workspaceMaterialization'
function repositoryWorkspaceFor(deps: Pick<TestTaskLaunchOptions, 'db' | 'repositoryWorkspace'>) {
  return (
    deps.repositoryWorkspace ??
    composeSqliteRepositoryWorkspaceStore(deps.db, composeRepositoryWorkspacePorts(deps.db))
  )
}

export async function resolveRepoSourceSingle(
  spec: RepoSourceSpec,
  input: StartTask,
  deps: TestTaskLaunchOptions,
): Promise<ResolvedRepoSource> {
  const appHome = deps.appHome ?? Paths.root
  return await resolveRepoSourceSingleWithProvider(spec, input, {
    appHome,
    repositoryWorkspace: repositoryWorkspaceFor(deps),
    loadFrozenSpaceLayout: async (sourceTaskId) =>
      await loadFrozenSpaceLayout(deps.db, sourceTaskId),
    ...(deps.secretBox === undefined ? {} : { secretBox: deps.secretBox }),
    ...(deps.cloneTimeoutMs === undefined ? {} : { cloneTimeoutMs: deps.cloneTimeoutMs }),
    ...(deps.internalSource === undefined ? {} : { internalSource: deps.internalSource }),
    ...(deps.preResolvedSource === undefined ? {} : { preResolvedSource: deps.preResolvedSource }),
    ...(deps.gitCommitIdentity === undefined ? {} : { gitCommitIdentity: deps.gitCommitIdentity }),
    ...(deps.sourceTerminationLaunchSignal === undefined
      ? {}
      : { sourceTerminationLaunchSignal: deps.sourceTerminationLaunchSignal }),
    ...(deps.workspaceCleanupHook === undefined
      ? {}
      : { workspaceCleanupHook: deps.workspaceCleanupHook }),
  })
}

export async function materializeSpace(
  input: StartTask,
  deps: TestTaskLaunchOptions,
  appHome: string,
  presetTaskId?: string,
): Promise<MaterializedSpace> {
  return await materializeSpaceWithProvider(
    input,
    {
      appHome,
      // RFC-710: a scratch materialization holds its lease in the test's table (hand the same one to the launch).
      materializingSpaces: deps.materializingSpaces ?? createMaterializingSpaces(),
      repositoryWorkspace: repositoryWorkspaceFor(deps),
      loadFrozenSpaceLayout: async (sourceTaskId) =>
        await loadFrozenSpaceLayout(deps.db, sourceTaskId),
      ...(deps.secretBox === undefined ? {} : { secretBox: deps.secretBox }),
      ...(deps.cloneTimeoutMs === undefined ? {} : { cloneTimeoutMs: deps.cloneTimeoutMs }),
      ...(deps.internalSource === undefined ? {} : { internalSource: deps.internalSource }),
      ...(deps.preResolvedSource === undefined
        ? {}
        : { preResolvedSource: deps.preResolvedSource }),
      ...(deps.gitCommitIdentity === undefined
        ? {}
        : { gitCommitIdentity: deps.gitCommitIdentity }),
      ...(deps.sourceTerminationLaunchSignal === undefined
        ? {}
        : { sourceTerminationLaunchSignal: deps.sourceTerminationLaunchSignal }),
      ...(deps.workspaceCleanupHook === undefined
        ? {}
        : { workspaceCleanupHook: deps.workspaceCleanupHook }),
    },
    presetTaskId,
  )
}
