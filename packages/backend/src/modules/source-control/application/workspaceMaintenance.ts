import { maintenancePieceFailure } from '@/platform/background/maintenancePieceFailure'
import type { MaintenancePieceFailure } from '@/platform/contracts/maintenanceJob'
import { createLogger } from '@/platform/logging/logger'
import type {
  WorkspaceAnchorQueries,
  WorkspaceMaintenanceFilesystem,
} from './ports/workspaceMaintenance'
import type { WorkspaceMaintenanceCommand } from '../public/commands'

type WorkspaceGcInput = Parameters<WorkspaceMaintenanceCommand['runGcPhase']>[0]
type WorkspaceGcReceipt = Awaited<ReturnType<WorkspaceMaintenanceCommand['runGcPhase']>>

const log = createLogger('workspace-maintenance')
const HOUR_MS = 60 * 60 * 1_000
export const WORKSPACE_ORPHAN_MIN_AGE_MS = 24 * HOUR_MS

function emptyReceipt(): WorkspaceGcReceipt {
  return { scanned: 0, removed: 0, skipped: 0 }
}

/**
 * The workspace maintenance phases that read no task state: aged scratch directories, orphan worktree leaves and partial
 * clones. RFC-724: the task workspace reclamation (worktree and iso phases, claims, recovery and finalization) is Task
 * Execution's; it reaches the directories through the reclamation participant. The anchor query is the only task fact
 * these phases need.
 */
export function createWorkspaceMaintenanceCommand(input: {
  readonly anchors: WorkspaceAnchorQueries
  readonly filesystem: WorkspaceMaintenanceFilesystem
}): WorkspaceMaintenanceCommand {
  const { anchors, filesystem } = input

  async function runScratch(now: number, active: ReadonlySet<string>): Promise<WorkspaceGcReceipt> {
    const directories = await filesystem.listScratchDirectories()
    if (directories.length === 0) return emptyReceipt()
    const anchored = await anchors.anchoredTaskIds(directories.map(({ taskId }) => taskId))
    let removed = 0
    let skipped = 0
    let failure: MaintenancePieceFailure | undefined
    for (const directory of directories) {
      if (
        active.has(directory.taskId) ||
        anchored.has(directory.taskId) ||
        (await filesystem.isMaterializingTask(directory.taskId))
      ) {
        skipped += 1
        continue
      }
      try {
        if (await filesystem.removeAgedPath(directory.path, now, WORKSPACE_ORPHAN_MIN_AGE_MS)) {
          removed += 1
        } else {
          skipped += 1
        }
      } catch (error) {
        log.warn('scratch orphan reap failed', {
          dir: directory.path,
          error: error instanceof Error ? error.message : String(error),
        })
        skipped += 1
        failure ??= maintenancePieceFailure(directory.path, error)
      }
    }
    return { scanned: directories.length, removed, skipped, failure }
  }

  async function runOrphan(now: number, active: ReadonlySet<string>): Promise<WorkspaceGcReceipt> {
    const leaves = await filesystem.listWorktreeLeaves()
    if (leaves.length === 0) return emptyReceipt()
    const anchored = await anchors.anchoredTaskIds(leaves.map(({ taskId }) => taskId))
    let removed = 0
    let skipped = 0
    let failure: MaintenancePieceFailure | undefined
    for (const leaf of leaves) {
      if (
        anchored.has(leaf.taskId) ||
        active.has(leaf.taskId) ||
        (await filesystem.isMaterializingTask(leaf.taskId))
      ) {
        skipped += 1
        continue
      }
      try {
        if (await filesystem.removeAgedPath(leaf.path, now, WORKSPACE_ORPHAN_MIN_AGE_MS)) {
          removed += 1
        } else {
          skipped += 1
        }
      } catch (error) {
        log.warn('worktree orphan reap failed', {
          dir: leaf.path,
          error: error instanceof Error ? error.message : String(error),
        })
        skipped += 1
        failure ??= maintenancePieceFailure(leaf.path, error)
      }
    }
    return { scanned: leaves.length, removed, skipped, failure }
  }

  return Object.freeze({
    async runGcPhase(gcInput: WorkspaceGcInput): Promise<WorkspaceGcReceipt> {
      const now = gcInput.now ?? Date.now()
      switch (gcInput.phase) {
        case 'scratch':
          return await runScratch(now, new Set(gcInput.activeTaskIds))
        case 'orphan':
          return await runOrphan(now, new Set(gcInput.activeTaskIds))
        case 'partial': {
          const receipt = await filesystem.runPartialCloneGc(now, gcInput.gitCloneTimeoutMs)
          return { ...receipt, skipped: receipt.scanned - receipt.removed }
        }
      }
    },
  })
}
