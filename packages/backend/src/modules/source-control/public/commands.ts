import type { MaintenancePieceFailure } from '@/platform/contracts/maintenanceJob'

// RFC-724: the worktree and iso phases, recovery and the claim finalization are Task Execution's
// (`createTaskWorkspacePruneCommand`); Source Control keeps the phases that read no task state.
type WorkspaceGcPhase = 'scratch' | 'orphan' | 'partial'

interface WorkspaceGcInput {
  readonly phase: WorkspaceGcPhase
  readonly activeTaskIds: readonly string[]
  readonly worktreeAutoGc: {
    readonly enabled: boolean
    readonly olderThanDays?: number
    readonly onlyMerged?: boolean
  }
  readonly gitCloneTimeoutMs: number
  readonly now?: number
}

interface WorkspaceGcReceipt {
  readonly scanned: number
  readonly removed: number
  readonly skipped: number
  /** RFC-747: the first directory that could not be removed; it is among the skipped. */
  readonly failure?: MaintenancePieceFailure
}

/** Provider-selected Source Control cleanup command consumed by RFC-338 (Task Execution's `worktreeGc` job). */
export interface WorkspaceMaintenanceCommand {
  runGcPhase(input: WorkspaceGcInput): Promise<WorkspaceGcReceipt>
}
