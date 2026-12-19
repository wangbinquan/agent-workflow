// RFC-724 (RFC-294 W5 step one) — the task workspace reclamation's lease and the cleanup plan its terminal-maintenance
// claim freezes, moved verbatim from source-control `application/workspaceMaintenance.ts`: Task Execution owns the
// candidates, both claims and the final stamp; Source Control only removes directories.

/** A workspace-prune lease (`tasks.workspace_pruning_at`) older than this is stale and may be claimed again. */
export const WORKSPACE_PRUNING_LEASE_MS = 30 * 60 * 1_000

/** The `cleanup_plan_json` of a `workspace-gc` terminal-maintenance claim (unchanged wire form). */
export interface WorkspaceGcCleanupPlanV1 {
  readonly v: 1
  readonly kind: 'workspace-prune' | 'iso-container'
  readonly taskId: string
}

export function parseCleanupPlan(value: string): WorkspaceGcCleanupPlanV1 | null {
  try {
    const parsed = JSON.parse(value) as Partial<WorkspaceGcCleanupPlanV1>
    if (
      parsed.v !== 1 ||
      (parsed.kind !== 'workspace-prune' && parsed.kind !== 'iso-container') ||
      typeof parsed.taskId !== 'string'
    ) {
      return null
    }
    return parsed as WorkspaceGcCleanupPlanV1
  } catch {
    return null
  }
}
