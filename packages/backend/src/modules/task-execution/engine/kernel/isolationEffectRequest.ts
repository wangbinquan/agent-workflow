import { sha256Hex } from '@/platform/contracts/hash'
import type { CanonRepo } from '../../application/ports/isolationHandle'

/** The task's repositories, as an isolation binding names them. */
export function isolationRepositories(
  repos: readonly Pick<CanonRepo, 'repoPath' | 'worktreePath' | 'mountPath' | 'baseBranch'>[],
) {
  return repos.map((repo) => ({
    repositoryRef: repo.repoPath,
    workspaceRef: repo.worktreePath,
    mount: repo.mountPath,
    baseBranch: repo.baseBranch,
  }))
}

/** Epoch-1 effect requests keep their wire keys and insertion order across mount projection. */
export function isolationCreateRequest(
  isoKeyRunId: string,
  repositories: readonly { mount: string; workspaceRef: string }[],
  forcedContainerPaths: readonly string[],
) {
  return {
    v: 1,
    isoKeyRunId,
    repos: repositories.map((repo) => ({
      worktreeDirName: repo.mount,
      worktreePathDigest: sha256Hex(repo.workspaceRef),
    })),
    forcedContainerPaths,
  }
}

export function isolationMergeRequest(
  nodeRunId: string,
  via: 'live' | 'replay',
  suppliedNodeTrees: boolean,
  repos: readonly { mountPath: string; baseSnapshot: string }[],
) {
  return {
    v: 1,
    nodeRunId,
    via,
    suppliedNodeTrees,
    repos: repos.map((repo) => ({
      worktreeDirName: repo.mountPath,
      baseSnapshot: repo.baseSnapshot,
    })),
  }
}

export function isolationCleanupRequest(
  dbNodeRunId: string,
  isoKey: string,
  repos: readonly { mountPath: string; isoWorktreePath: string }[],
) {
  return {
    v: 1,
    dbNodeRunId,
    isoKey,
    repos: repos.map((repo) => ({
      worktreeDirName: repo.mountPath,
      isoWorktreePathDigest: sha256Hex(repo.isoWorktreePath),
    })),
  }
}
