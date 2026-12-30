import { isTaskWorkspaceUnbound } from '@agent-workflow/shared'
import { isSingleRootRepository } from '@agent-workflow/shared'
import { existsSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'

import { removeDirectoryWithRetry } from '@/platform/workspace/local/fsReclaim'
import {
  deleteSnapshotRefs,
  removeWorktree,
  withWorktreeRegistryLock,
} from '@/modules/source-control/infrastructure/local/gitRepository'
import { runGit } from '@/platform/execution/local/gitProcess'
import { maintenancePieceFailure } from '@/platform/background/maintenancePieceFailure'
import { DomainError } from '@/platform/errors/domainErrors'
import { createLogger } from '@/platform/logging/logger'
import type {
  TaskDirectory,
  TaskWorkspaceReclamationMount,
  TaskWorkspaceReclamationTarget,
  WorkspaceListing,
  WorkspaceMaintenanceEffectsFilesystem,
} from '../application/ports/workspaceMaintenance'
import type { WorkspaceRef } from '../domain/workspaceRef'
import { WORKSPACE_ORPHAN_MIN_AGE_MS } from '../application/workspaceMaintenance'

const PARTIAL_CLONE_DIRECTORY = /~partial~[0-9A-HJKMNP-TV-Z]{26}$/
const log = createLogger('workspace-maintenance-filesystem')

const NOT_REMOVED = 'workspace-directory-not-removed'

/** RFC-747: a directory that is still there was not reclaimed, and the caller has to hear of it, or nobody does. */
async function removeDirectory(path: string): Promise<void> {
  // RFC-356 T5：Windows 上一击即弃会在句柄尚未释放时留下整棵树。
  const { removed, lastError } = await removeDirectoryWithRetry(path, { log })
  if (!removed) throw new DomainError(NOT_REMOVED, lastError ?? path, 'internal')
}

/** RFC-747: the names of the folders in one. A folder that cannot be read has none, and says so; the caller goes on. */
function foldersIn(path: string): WorkspaceListing<string> {
  if (!existsSync(path)) return { found: [] }
  try {
    const entries = readdirSync(path, { withFileTypes: true })
    return { found: entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name) }
  } catch (error) {
    log.warn('failed to read a folder of the workspace clean-up', {
      path,
      error: error instanceof Error ? error.message : String(error),
    })
    return { found: [], failure: maintenancePieceFailure(path, error) }
  }
}

function taskDirectoriesIn(root: string): WorkspaceListing<TaskDirectory> {
  const { found, failure } = foldersIn(root)
  return {
    found: found.map((taskId) => ({ taskId, path: join(root, taskId) as WorkspaceRef })),
    failure,
  }
}

export function createNodeWorkspaceMaintenanceFilesystem(input: {
  readonly appHome: string
  readonly isMaterializingTask: (taskId: string) => boolean
  readonly invalidateWorkspacePath: (path: string) => void
}): WorkspaceMaintenanceEffectsFilesystem {
  return Object.freeze({
    exists: existsSync,
    isMaterializingTask: input.isMaterializingTask,

    async removeWorkspace(
      task: TaskWorkspaceReclamationTarget,
      repositories: readonly TaskWorkspaceReclamationMount[],
    ): Promise<boolean> {
      const workspaceExisted =
        !isTaskWorkspaceUnbound(task.worktreePath) && existsSync(task.worktreePath)
      // An absent legacy task_repos projection still denotes the task-level root.
      const mounts = repositories.length === 0 ? [''] : repositories.map((repo) => repo.mountPath)
      if (task.spaceKind === 'scratch') {
        if (workspaceExisted) {
          try {
            await removeDirectory(task.worktreePath)
          } finally {
            // A removal that failed may have taken half of the files with it.
            input.invalidateWorkspacePath(task.worktreePath)
          }
        }
      } else if (!isSingleRootRepository(mounts)) {
        for (const repository of repositories) {
          if (
            !isTaskWorkspaceUnbound(repository.worktreePath) &&
            existsSync(repository.worktreePath)
          ) {
            await removeWorktree({
              repoPath: repository.repoPath,
              worktreePath: repository.worktreePath,
              force: true,
            })
            input.invalidateWorkspacePath(repository.worktreePath)
          }
          await deleteSnapshotRefs(repository.repoPath, task.id)
        }
        if (workspaceExisted) await removeDirectory(task.worktreePath)
      } else {
        if (workspaceExisted) {
          await removeWorktree({
            repoPath: task.repoPath,
            worktreePath: task.worktreePath,
            force: true,
          })
          input.invalidateWorkspacePath(task.worktreePath)
        }
        // Replay even if the worktree path disappeared between I/O and the
        // durable finalize: snapshot refs are an independently durable tail.
        await deleteSnapshotRefs(task.repoPath, task.id)
      }
      return workspaceExisted
    },

    async removeIsoContainer(
      task: TaskWorkspaceReclamationTarget | null,
      taskId: string,
    ): Promise<boolean> {
      const containerRoot = join(input.appHome, 'iso', taskId)
      const existed = existsSync(containerRoot)
      // RFC-356 T5：退避删除。容器是装着 N 棵 iso 工作树的普通父目录，
      // 所以这里**不能**走 `reclaimWorktreePath` 的阶梯（它会先撞
      // `is not a working tree`），只能整体删。
      try {
        await removeDirectory(containerRoot)
      } finally {
        // What a failed removal took with it is gone from the registry too.
        for (const worktreePath of task === null ? [] : [task.worktreePath, task.repoPath]) {
          if (!isTaskWorkspaceUnbound(worktreePath) && existsSync(worktreePath)) {
            // RFC-356 T5：`prune` 改到 registry 锁内执行——它与
            // `worktree add` / `remove` 一样改 common-dir 注册表，不持锁时会把
            // 另一个任务半初始化的注册项观察到并删掉（`services/task.ts` 记着
            // 这条 RFC-287 五轮门实证）。这处此前是全仓唯一一个裸 prune。
            await withWorktreeRegistryLock(worktreePath, () =>
              runGit(worktreePath, ['worktree', 'prune']),
            ).catch(() => {})
          }
        }
      }
      return existed
    },

    async isMerged(worktreePath: string, baseBranch: string, branch: string): Promise<boolean> {
      try {
        const result = await runGit(worktreePath, [
          'merge-base',
          '--is-ancestor',
          branch,
          baseBranch,
        ])
        return result.exitCode === 0
      } catch {
        return false
      }
    },

    listScratchDirectories() {
      return taskDirectoriesIn(join(input.appHome, 'scratch'))
    },

    listWorktreeLeaves() {
      const root = join(input.appHome, 'worktrees')
      const repositories = foldersIn(root)
      const found: TaskDirectory[] = []
      let failure = repositories.failure
      for (const repository of repositories.found) {
        const tasks = taskDirectoriesIn(join(root, repository))
        found.push(...tasks.found)
        failure ??= tasks.failure
      }
      return { found, failure }
    },

    listIsoTaskIds: () => foldersIn(join(input.appHome, 'iso')),

    async removeAgedPath(path: WorkspaceRef, now: number, minAgeMs: number): Promise<boolean> {
      if (now - statSync(path).mtimeMs < minAgeMs) return false
      await removeDirectory(path)
      return true
    },

    async runPartialCloneGc(now: number, cloneTimeoutMs: number) {
      const root = join(input.appHome, 'repos')
      const minAgeMs = Math.max(WORKSPACE_ORPHAN_MIN_AGE_MS, 2 * cloneTimeoutMs)
      const clones = foldersIn(root)
      let scanned = 0
      let removed = 0
      let failure = clones.failure
      for (const name of clones.found) {
        if (!PARTIAL_CLONE_DIRECTORY.test(name)) continue
        scanned += 1
        const path = join(root, name)
        try {
          if (now - statSync(path).mtimeMs < minAgeMs) continue
          // RFC-356 T5：半成品 clone 目录同样可能被 Windows 上尚未退出的 git
          // 句柄占着——退避一次，并按真实结果计数（此前无条件 +1）。
          const reclaimed = await removeDirectoryWithRetry(path, { log })
          if (reclaimed.removed) removed += 1
          else failure ??= { piece: path, code: NOT_REMOVED, message: reclaimed.lastError ?? path }
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error)
          log.warn('failed to remove an orphaned partial clone directory', { path, error: message })
          failure ??= { piece: path, code: NOT_REMOVED, message }
        }
      }
      return { scanned, removed, failure }
    },
  })
}
