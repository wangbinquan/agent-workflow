// RFC-370 §9.2 V3 — hosted workspace maintenance (GC) on task volumes.
//
// GC removes directories *inside* a volume (a task's worktree, isolation
// containers, aged orphans); the volume itself (`/work/runs`, `/work/logs`, …)
// is closed only when its owner is deleted or archived (task archive is the
// hosted retention path). Sweeps never wake a paused parent:
// they only visit parents the platform currently runs, and existence checks
// answer from the parent's platform state while it is dormant.
import { isTaskWorkspaceUnbound } from '@agent-workflow/shared'
import { maintenancePieceFailure } from '@/platform/background/maintenancePieceFailure'
import type { MaintenancePieceFailure } from '@/platform/contracts/maintenanceJob'
import type { WorkspaceHelper } from '@/platform/crewstation/workspaceProtocol'
import { createLogger } from '@/platform/logging/logger'
import type {
  PartialCloneGcReceipt,
  TaskDirectory,
  WorkspaceListing,
  WorkspaceMaintenanceEffectsFilesystem,
} from '../../application/ports/workspaceMaintenance'
import type { WorkspacePresenceQueries } from '../../application/ports/workspacePresence'
import type { WorkspaceRef } from '../../domain/workspaceRef'
import type { HostedTaskWorkspaces } from './taskWorkspace'
import { hostedWorkspaceReference, parseHostedWorkspaceReference } from './workspaceReference'

const log = createLogger('workspace-maintenance')

/** RFC-726: the hosted presence query is the maintenance existence check; an unbound reference (`null`) is absent, as the
 * stored empty reference always was (the check's own `''` answer), without a helper call. */
export function hostedWorkspacePresence(
  filesystem: Pick<WorkspaceMaintenanceEffectsFilesystem, 'exists'>,
): WorkspacePresenceQueries {
  return Object.freeze({
    exists: (reference: WorkspaceRef | null) =>
      reference === null ? false : filesystem.exists(reference),
  })
}

export function createHostedWorkspaceMaintenance(input: {
  readonly helper: WorkspaceHelper
  readonly workspaces: Pick<HostedTaskWorkspaces, 'find' | 'probe' | 'listRunning'>
  readonly isMaterializingTask: (taskId: string) => boolean
}): WorkspaceMaintenanceEffectsFilesystem {
  const observedIsoOwners = new Map<string, Set<string>>()
  const call = <T>(taskId: string, method: string, args: readonly unknown[]) =>
    input.helper.call<T>(taskId, 'workspace-maintenance', { method, args })
  const native = <T extends { readonly worktreePath: string; readonly repoPath: string }>(
    row: T,
    owner: string,
  ): T => {
    const path = (reference: string) => {
      if (isTaskWorkspaceUnbound(reference)) return ''
      const location = parseHostedWorkspaceReference(reference)
      if (location.taskId !== owner) throw new Error('hosted-workspace-owner-mismatch')
      return location.path
    }
    return { ...row, worktreePath: path(row.worktreePath), repoPath: path(row.repoPath) }
  }
  /**
   * RFC-747: asks one running container after the other. One that does not answer, or that could not do all of it, is
   * named by the task it belongs to; a path alone would not say in which container. The others are asked all the same.
   */
  const eachRunning = async (
    ask: (taskId: string) => Promise<MaintenancePieceFailure | undefined>,
  ): Promise<MaintenancePieceFailure | undefined> => {
    let failure: MaintenancePieceFailure | undefined
    for (const { taskId } of await input.workspaces.listRunning()) {
      try {
        const inside = await ask(taskId)
        if (inside !== undefined)
          failure ??= { ...inside, piece: taskId, message: `${inside.piece}: ${inside.message}` }
      } catch (error) {
        log.warn('a task container took no part in the workspace clean-up', {
          taskId,
          error: error instanceof Error ? error.message : String(error),
        })
        failure ??= maintenancePieceFailure(taskId, error)
      }
    }
    return failure
  }
  /** A container keeps the program it was created with: one from before RFC-747 answers the bare list. */
  const listed = async <Found>(
    taskId: string,
    method: string,
  ): Promise<WorkspaceListing<Found>> => {
    const answer = await call<WorkspaceListing<Found> | readonly Found[]>(taskId, method, [])
    return 'found' in answer ? answer : { found: answer }
  }
  const directories = async (method: string): Promise<WorkspaceListing<TaskDirectory>> => {
    const found: TaskDirectory[] = []
    const failure = await eachRunning(async (owner) => {
      const inside = await listed<{ taskId: string; path: string }>(owner, method)
      for (const directory of inside.found)
        found.push({ ...directory, path: hostedWorkspaceReference(owner, directory.path) })
      return inside.failure
    })
    return { found, failure }
  }
  return {
    async exists(reference) {
      if (reference === '') return false
      const location = parseHostedWorkspaceReference(reference)
      const state = await input.workspaces.probe(location.taskId)
      if (state === 'absent' || state === 'gone') return false
      // A paused (or failed, rebuildable) volume keeps every path: only GC
      // removes paths, and GC runs against a running parent.
      if (state === 'dormant') return true
      return input.helper.call(location.taskId, 'exists', { path: location.path })
    },
    isMaterializingTask: input.isMaterializingTask,
    async removeWorkspace(task, repositories) {
      const owner = isTaskWorkspaceUnbound(task.worktreePath)
        ? task.id
        : parseHostedWorkspaceReference(task.worktreePath).taskId
      // Borrowed call/fusion workspaces are the parent's canonical scene. A
      // child GC receipt cannot remove that scene.
      if (owner !== task.id) return false
      // No registered parent: there is no volume holding the worktree. The
      // parent is closed by the owner's deletion, never by GC.
      if ((await input.workspaces.find(owner)) === null) return false
      return call<boolean>(owner, 'removeWorkspace', [
        native(task, owner),
        repositories.map((row) => native(row, owner)),
      ])
    },
    async removeIsoContainer(task, taskId) {
      const owners =
        task !== null && !isTaskWorkspaceUnbound(task.worktreePath)
          ? [parseHostedWorkspaceReference(task.worktreePath).taskId]
          : [...(observedIsoOwners.get(taskId) ?? [])]
      if (owners.length === 0) throw new Error('hosted-isolation-owner-unobserved')
      let removed = false
      for (const owner of owners) {
        if ((await input.workspaces.find(owner)) === null) continue
        removed =
          (await call<boolean>(owner, 'removeIsoContainer', [
            task === null ? null : native(task, owner),
            taskId,
          ])) || removed
      }
      return removed
    },
    isMerged(reference, base, branch) {
      const location = parseHostedWorkspaceReference(reference)
      return call(location.taskId, 'isMerged', [location.path, base, branch])
    },
    listScratchDirectories: () => directories('listScratchDirectories'),
    listWorktreeLeaves: () => directories('listWorktreeLeaves'),
    async listIsoTaskIds() {
      observedIsoOwners.clear()
      const failure = await eachRunning(async (owner) => {
        const inside = await listed<string>(owner, 'listIsoTaskIds')
        for (const id of inside.found) {
          const owners = observedIsoOwners.get(id) ?? new Set<string>()
          owners.add(owner)
          observedIsoOwners.set(id, owners)
        }
        return inside.failure
      })
      return { found: [...observedIsoOwners.keys()], failure }
    },
    removeAgedPath(reference, now, minAgeMs) {
      const location = parseHostedWorkspaceReference(reference)
      return call(location.taskId, 'removeAgedPath', [location.path, now, minAgeMs])
    },
    async runPartialCloneGc(now, cloneTimeoutMs) {
      let scanned = 0
      let removed = 0
      const failure = await eachRunning(async (owner) => {
        const inside = await call<PartialCloneGcReceipt>(owner, 'runPartialCloneGc', [
          now,
          cloneTimeoutMs,
        ])
        scanned += inside.scanned
        removed += inside.removed
        return inside.failure
      })
      return { scanned, removed, failure }
    },
  }
}
