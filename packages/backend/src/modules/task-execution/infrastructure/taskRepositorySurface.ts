/** RFC-395 II-a: retain execution exports over the shared storage projection. */
import { boundWorkspaceRef, storedRepositoryRef } from '@/modules/source-control/public/types'
import type { TaskEngineMount } from '../application/ports/taskEngineMount'
import {
  projectStoredTaskRepositoryMounts,
  type TaskRepositorySurfaceColumns,
} from '@/platform/persistence/taskRepositorySurface'

export {
  decodeRequestedSource,
  projectStoredTaskRepositorySurface,
  projectStoredTaskRepositorySummary,
  projectStoredTaskRepositoryMounts,
  type TaskRepositorySourceColumns,
  type TaskRepositorySurfaceColumns,
} from '@/platform/persistence/taskRepositorySurface'

/**
 * RFC-727: the drive's mounts as the engine holds them. Stored mounts pass through (the drive's loader branded them); a
 * task without mount rows gets the one synthesized from its stored surface, branded here — bound, as the loader's: a
 * drive runs only after its repository preparation answered `ready` (a bound task root).
 */
export function projectTaskEngineMounts(
  task: TaskRepositorySurfaceColumns,
  mounts: readonly TaskEngineMount[],
): TaskEngineMount[] {
  if (mounts.length > 0) return [...mounts]
  return projectStoredTaskRepositoryMounts(task, []).map((mount) => ({
    ...mount,
    repoPath: storedRepositoryRef(mount.repoPath),
    worktreePath: boundWorkspaceRef(mount.worktreePath),
  }))
}
