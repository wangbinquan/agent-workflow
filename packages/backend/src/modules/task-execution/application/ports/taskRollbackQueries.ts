import type { WorkspaceRef } from '@/modules/source-control/public/types'

/** Provider-neutral projection required before a node-run workspace rollback. RFC-726: references branded by the row
 * mapper, in their stored spelling (`''` is unbound). */
export interface TaskRollbackRepositorySnapshot {
  readonly worktreePath: WorkspaceRef | ''
  readonly mountPath: string
}

export interface TaskRollbackTargetSnapshot {
  readonly taskId: string
  readonly worktreePath: WorkspaceRef | ''
  readonly repositories: readonly TaskRollbackRepositorySnapshot[]
}

/**
 * Closed task/workspace read boundary.  Provider clients and query builders
 * stay in the selected infrastructure adapter; filesystem rollback mechanics
 * consume only this immutable projection.
 */
export interface TaskRollbackQueries {
  load(taskId: string): Promise<TaskRollbackTargetSnapshot | null>
}
