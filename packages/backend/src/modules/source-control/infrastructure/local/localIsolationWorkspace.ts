import { existsSync } from 'node:fs'
import { join } from 'node:path'
import type {
  IsolationConflict,
  IsolationWorkspace,
  IsolationWorkspaceBinding,
  IsolationWorkspaceFactory,
  IsolationWorkspaceScope,
} from '../../application/ports/isolationWorkspace'
import {
  chooseIsoWorkspaceKey,
  completeHumanResolvedConflict,
  createNodeIso,
  discardIsolationWorkspace,
  isoKeyOf,
  mergeBackNodeIso,
  rebuildIsoHandle,
  resolveConflictWithAgent,
  prepareConflictResolution,
  snapshotNodeIsoFinal,
  undoPriorShardDeltaInIso,
  type SubmoduleMergeResolutions,
} from '@/modules/source-control/infrastructure/local/nodeIsolation'
import { catchUpNodeIso } from './nodeIsolationCatchUp'
import type { NativeIsoHandle, NativeMergeBackConflict } from './nativeIsolationHandle'
import type { RepositoryRef, WorkspaceRef } from '../../domain/workspaceRef'
import {
  gitBlobHashes,
  gitChangedFiles,
} from '@/modules/source-control/infrastructure/local/gitRepository'
import { runGit } from '@/platform/execution/local/gitProcess'

/**
 * RFC-727: the native mechanics work on host paths; this adapter is the port boundary, so it brands what it hands out
 * (a native path is the workspace or repository reference the port spells) and hands the native code plain strings.
 */
const workspaceRefOf = (path: string) => path as WorkspaceRef
const repositoryRefOf = (path: string) => path as RepositoryRef

/** Task-image preparation uses precisely the same conflict interpretation. */
export function prepareLocalIsolationConflict(conflict: IsolationConflict, containerRef: string) {
  return prepareConflictResolution(nativeConflict(conflict), { containerPath: containerRef })
}

function describeWorkspace(handle: NativeIsoHandle): IsolationWorkspace {
  return {
    taskId: handle.taskId,
    key: handle.nodeRunId,
    dbNodeRunId: handle.dbNodeRunId,
    isolationRef: workspaceRefOf(handle.containerPath),
    workspaceRef: workspaceRefOf(handle.containerPath),
    passthrough: handle.passthrough,
    repositories: handle.repos.map((repo) => ({
      repositoryRef: repositoryRefOf(repo.repoPath),
      canonicalRef: workspaceRefOf(repo.canonWorktreePath),
      workspaceRef: workspaceRefOf(repo.isoWorktreePath),
      mount: repo.mountPath,
      baseBranch: repo.baseBranch,
      baseSnapshot: repo.baseSnapshot,
      taskBaseHead: repo.taskBaseHead,
      forcedRelativePaths: repo.forcedRepoRelPaths,
      submoduleBases: repo.subBases,
      poolRefs: repo.poolDirs,
      pendingSubResolutions: repo.pendingSubResolves,
    })),
  }
}

function nativeHandle(workspace: IsolationWorkspace): NativeIsoHandle {
  return {
    taskId: workspace.taskId,
    nodeRunId: workspace.key,
    dbNodeRunId: workspace.dbNodeRunId,
    containerPath: workspace.workspaceRef,
    passthrough: workspace.passthrough,
    repos: workspace.repositories.map((repo) => ({
      repoPath: repo.repositoryRef,
      canonWorktreePath: repo.canonicalRef,
      isoWorktreePath: repo.workspaceRef,
      mountPath: repo.mount,
      baseBranch: repo.baseBranch,
      baseSnapshot: repo.baseSnapshot,
      taskBaseHead: repo.taskBaseHead,
      forcedRepoRelPaths: repo.forcedRelativePaths,
      subBases: repo.submoduleBases,
      poolDirs: repo.poolRefs,
      pendingSubResolves: repo.pendingSubResolutions,
    })),
  }
}

/** Native topology mutations survive both completion and rejection. */
function retainTopology(workspace: IsolationWorkspace, handle: NativeIsoHandle): void {
  for (let index = 0; index < handle.repos.length; index += 1) {
    const target = workspace.repositories[index]!
    const native = handle.repos[index]!
    target.forcedRelativePaths = native.forcedRepoRelPaths
    target.submoduleBases = native.subBases
    target.poolRefs = native.poolDirs
    target.pendingSubResolutions = native.pendingSubResolves
  }
}

function describeConflict(conflict: NativeMergeBackConflict): IsolationConflict {
  return {
    mount: conflict.mountPath,
    paths: conflict.paths,
    mergedTree: conflict.mergedTree,
    rawConflictOutput: conflict.rawConflictOutput,
    base: conflict.base,
    canonicalRef: workspaceRefOf(conflict.canonWorktreePath),
    taskBaseHead: conflict.taskBaseHead,
    salvagedPaths: conflict.salvagedPaths,
    forcedRelativePaths: conflict.forcedRepoRelPaths,
  }
}

function nativeConflict(conflict: IsolationConflict): NativeMergeBackConflict {
  return {
    mountPath: conflict.mount,
    paths: conflict.paths,
    mergedTree: conflict.mergedTree,
    rawConflictOutput: conflict.rawConflictOutput,
    base: conflict.base,
    canonWorktreePath: conflict.canonicalRef,
    taskBaseHead: conflict.taskBaseHead,
    salvagedPaths: conflict.salvagedPaths,
    forcedRepoRelPaths: conflict.forcedRelativePaths,
  }
}

/** Shared native merge receiver; task-image continuations add durable submodule receipts. */
export async function mergeLocalIsolationWorkspace(
  workspace: IsolationWorkspace,
  trees: Record<string, string>,
  log?: Parameters<IsolationWorkspaceScope['merge']>[2],
  resolveSubConflict?: Parameters<IsolationWorkspaceScope['merge']>[3],
  submoduleResolutions?: SubmoduleMergeResolutions,
): Promise<Awaited<ReturnType<IsolationWorkspaceScope['merge']>>> {
  const handle = nativeHandle(workspace)
  try {
    const result = await mergeBackNodeIso(
      handle,
      trees,
      log,
      resolveSubConflict === undefined
        ? undefined
        : (conflict) => resolveSubConflict(describeConflict(conflict)),
      submoduleResolutions,
    )
    return { clean: result.clean, conflicts: result.conflicts.map(describeConflict), workspace }
  } finally {
    retainTopology(workspace, handle)
  }
}

function bindLocalIsolationWorkspace(
  appHome: string,
  binding: IsolationWorkspaceBinding,
): IsolationWorkspaceScope {
  const canonRepos = binding.repositories.map((repo) => ({
    repoPath: repo.repositoryRef,
    worktreePath: repo.workspaceRef,
    mountPath: repo.mount,
    baseBranch: repo.baseBranch,
  }))
  return Object.freeze<IsolationWorkspaceScope>({
    recoverKey: isoKeyOf,
    chooseGeneration: (baseKey, log) =>
      chooseIsoWorkspaceKey({
        appHome,
        taskId: binding.taskId,
        baseKey,
        canonRepos,
        ...(log === undefined ? {} : { log }),
      }),
    async create(input) {
      return describeWorkspace(
        await createNodeIso({
          appHome,
          taskId: binding.taskId,
          nodeRunId: input.key,
          dbNodeRunId: input.dbNodeRunId,
          canonRepos,
          ...(input.forcedContainerPaths === undefined
            ? {}
            : { forcedContainerPaths: input.forcedContainerPaths }),
          ...(input.submoduleMode === undefined ? {} : { submoduleMode: input.submoduleMode }),
          ...(input.submoduleJobs === undefined ? {} : { submoduleJobs: input.submoduleJobs }),
          ...(input.log === undefined ? {} : { log: input.log }),
        }),
      )
    },
    restore(input) {
      return describeWorkspace(
        rebuildIsoHandle({
          appHome,
          taskId: binding.taskId,
          nodeRunId: input.key,
          dbNodeRunId: input.dbNodeRunId,
          canonRepos,
          baseSnapshots: input.baseSnapshots,
          taskBaseHeads: input.taskBaseHeads,
          ...(input.forcedContainerPaths === undefined
            ? {}
            : { forcedContainerPaths: input.forcedContainerPaths }),
          ...(input.submodules === undefined
            ? {}
            : {
                submodules: Object.fromEntries(
                  Object.entries(input.submodules).map(([mount, topology]) => [
                    mount,
                    {
                      subBases: topology.submoduleBases,
                      ...(topology.poolRefs === undefined ? {} : { poolDirs: topology.poolRefs }),
                      ...(topology.pendingSubResolutions === undefined
                        ? {}
                        : { pendingSubResolves: topology.pendingSubResolutions }),
                    },
                  ]),
                ),
              }),
        }),
      )
    },
    head: (workspaceRef) => runGit(workspaceRef, ['rev-parse', 'HEAD']),
    submodulePresence: (workspaceRef) => existsSync(join(workspaceRef, '.gitmodules')),
    changedFiles: gitChangedFiles,
    blobHashes: gitBlobHashes,
    async snapshot(workspace, log, extraForcedContainerPaths) {
      const handle = nativeHandle(workspace)
      try {
        const trees = await snapshotNodeIsoFinal(handle, log, extraForcedContainerPaths)
        return { trees, workspace }
      } finally {
        retainTopology(workspace, handle)
      }
    },
    merge: mergeLocalIsolationWorkspace,
    async catchUp(workspace, log) {
      const { handle, left } = await catchUpNodeIso(nativeHandle(workspace), log)
      return {
        workspace: describeWorkspace(handle),
        left: left.map(({ mountPath, reason }) => ({ mount: mountPath, reason })),
      }
    },
    undoShard: (input) =>
      undoPriorShardDeltaInIso(
        input.workspaceRef,
        input.priorNodeCommit,
        input.priorBaseCommit,
        input.log,
        input.forcedRelativePaths,
      ),
    discard: (workspace, log, writeWindow, onProgress) =>
      discardIsolationWorkspace(nativeHandle(workspace), log, writeWindow, onProgress),
    async resolveConflict(conflict, input) {
      const result = await resolveConflictWithAgent(nativeConflict(conflict), {
        containerPath: input.containerRef,
        // The native resolver hands the agent its resolve-iso path; the port's agent receives it as a reference.
        runAgent: (prompt, cwd, manifest) => input.runAgent(prompt, workspaceRefOf(cwd), manifest),
        ...(input.log === undefined ? {} : { log: input.log }),
      })
      return { resolved: result.resolved, unresolved: result.unresolved }
    },
    completeHumanConflict: (workspace, trees, log) =>
      completeHumanResolvedConflict(nativeHandle(workspace), trees, log),
  })
}

/**
 * Construction and binding do not touch the filesystem or Git. RFC-725: the storage root is the factory's (the
 * standalone profile's app home; a task image's volume root), no longer each binding's.
 */
export function createLocalIsolationWorkspaceFactory(input: {
  readonly appHome: string
}): IsolationWorkspaceFactory {
  return Object.freeze({
    bind: (binding: IsolationWorkspaceBinding) =>
      bindLocalIsolationWorkspace(input.appHome, binding),
  })
}
