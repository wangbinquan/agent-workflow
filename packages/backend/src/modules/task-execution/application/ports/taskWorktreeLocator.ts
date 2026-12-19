import type { WorkspaceRef } from '@/modules/source-control/public/types'

/** RFC-726: references branded where the rows are read, in their stored spelling (`''` is unbound). */
export interface TaskWorktreeLocation {
  readonly taskId: string
  readonly worktreePath: WorkspaceRef | ''
  readonly baseCommit: string | null
  readonly repos: readonly {
    readonly ordinal: number
    readonly mountPath: string
    readonly worktreePath: WorkspaceRef | ''
    readonly baseCommit: string | null
  }[]
}

export interface TaskWorktreeLocator {
  find(taskId: string): Promise<TaskWorktreeLocation | null>
}
