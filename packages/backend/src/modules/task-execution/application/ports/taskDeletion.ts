import type { TaskStatus, Task } from '@agent-workflow/shared'
import type { RepositoryRef, WorkspaceRef } from '@/modules/source-control/public/types'
import type { TerminalMaintenanceClaim } from '../../domain/ownership'
import type { DeleteCleanupPlanV2 } from '../../domain/taskDeleteCleanupPlan'
import type { TaskDeletionCollaborationPort } from './taskDeletionCollaboration'
import type { TaskDeletionEffects } from './taskDeletionContentEffects'
import type { TaskExecutionPermits } from './taskExecutionPermits'
import type { ActiveTaskExecutionParticipant } from './taskExecutionRuntimeParticipants'
import type { TerminalMaintenanceStore } from './terminalMaintenanceStore'

/** 删除场景需要的树、工作区与生命周期投影，不暴露原始 Task 行。 */
export interface TaskDeletionContext {
  readonly id: string
  readonly status: TaskStatus
  readonly spaceKind: Task['spaceKind']
  readonly worktreePath: string
  readonly repoPath: string
  readonly parentTaskId: string | null
  readonly parentNodeRunId: string | null
}

/** RFC-726: the references are branded by the row mapper, in their stored spelling (`''` is unbound). */
export interface TaskDeletionWorkspaces {
  readonly tasks: readonly {
    readonly id: string
    readonly spaceKind: Task['spaceKind']
    readonly repoPath: RepositoryRef | ''
    readonly worktreePath: WorkspaceRef | ''
  }[]
  readonly repositories: readonly {
    readonly taskId: string
    readonly repoPath: RepositoryRef | ''
    readonly worktreePath: WorkspaceRef | ''
  }[]
}

export interface TaskDeletionQueries {
  read(taskId: string): Promise<TaskDeletionContext | undefined>
  status(taskId: string): Promise<{ readonly status: TaskStatus } | undefined>
  workspaces(taskIds: readonly string[]): Promise<TaskDeletionWorkspaces>
  nonTerminalDescendant(rootId: string): Promise<{ id: string; status: string } | null>
}

/** 与调用方现有删除事务共用句柄；子树枚举、删除与父链物化值更新顺序由调用方保持。 */
export interface TaskDeletionParticipant {
  status(taskId: string): Promise<{ readonly status: TaskStatus } | undefined>
  cascade(
    taskId: string,
  ): Promise<readonly { readonly id: string; readonly ownerUserId: string | null }[]>
  deleteRoot(taskId: string): Promise<void>
  recomputeAncestors(parentTaskId: string | null): Promise<void>
  /** RFC-633 §7.2: the tasks above a deleted subtree, from `parentTaskId` up, nearest first. */
  ancestors(parentTaskId: string | null): Promise<readonly string[]>
}

/** RFC-692: one deleted task's live audience, frozen inside the deletion transaction (owner and collaborators). */
export interface TaskDeletedAudience {
  readonly taskId: string
  readonly visibleUserIds: ReadonlySet<string>
}

/** RFC-692: what the deletion takes from its transaction, built where HEAD built it (after the claim check). */
export interface TaskDeletionTransactionParticipants {
  /** Task-execution's subtree / delete / ancestor statements on this transaction. */
  readonly deletion: TaskDeletionParticipant
  /** Collaboration's half (the frozen audience snapshot, the feedback rows), bound to this transaction. */
  readonly collaboration: TaskDeletionCollaborationPort
}

/**
 * RFC-692: the deletion's transaction (`application/taskDeletion.ts` writes the callback inline). Each member is one call
 * HEAD's callback made on its transaction, verbatim; the claim protocol refuses a moved claim itself.
 */
export interface TaskDeletionSession {
  /** The terminal maintenance claim must still be the one the deletion froze, at `io-complete`. */
  assertClaim(claim: TerminalMaintenanceClaim): Promise<void>
  /** The deletion participant and collaboration's half on this transaction (each call builds them, as HEAD did once). */
  participants(): TaskDeletionTransactionParticipants
  /**
   * RFC-633 §7.2: the run statistics projection's half of the deletion, on this transaction — present only when the
   * deployment binds one (absent: no projection, and the use case reads no ancestors for it).
   */
  readonly observeDeleted?: (
    input: Readonly<{ taskIds: readonly string[]; ancestorTaskIds: readonly string[] }>,
  ) => Promise<void>
  /** Advance the claim to `db-finalized` at `now` (the claim transition protocol). */
  finalizeClaim(claim: TerminalMaintenanceClaim, now: number): Promise<TerminalMaintenanceClaim>
}

/** RFC-692: the deletion's store on the root handle (`infrastructure/taskDeletionStore.ts`). */
export interface TaskDeletionStore {
  /** The deletion's reads on the root handle (a new reader per call, as HEAD built one per deletion). */
  queries(): TaskDeletionQueries
  /** The terminal maintenance claims on the root handle (a new store per call, as HEAD built one per deletion). */
  maintenance(): TerminalMaintenanceStore
  /** Opens the deletion transaction (SQLite replays the callback on writer contention; PostgreSQL does not replay). */
  transaction<T>(body: (session: TaskDeletionSession) => Promise<T>): Promise<T>
  /** RFC-633 §7.2: the deletion committed — the statistics pages hear about it (no-op without a projection). */
  afterDeletedCommit(taskIds: readonly string[]): void
  /** Best-effort disk cleanup of the frozen plan with the deployment's effects. */
  cleanup(plan: DeleteCleanupPlanV2, effects: TaskDeletionEffects): Promise<'done' | 'pending'>
  /** RFC-671: one `task.deleted` frame on the application's tasks-list topic, gated to the frozen audience. */
  announceDeleted(audience: TaskDeletedAudience): void
}

/** RFC-692: what a deletion reports (the route's `TaskRouteDeleteResult`, structurally). */
export interface TaskDeletionResult {
  readonly taskId: string
  readonly cleanup: 'done' | 'pending'
}

/** RFC-692: the deletion's whole dependency surface. */
export interface TaskDeletionDependencies {
  readonly store: TaskDeletionStore
  readonly executionPermits: TaskExecutionPermits
  readonly activity: ActiveTaskExecutionParticipant
  /** RFC-526: the deployment's deletion effects (required; the daemon gives its selection's). */
  readonly effects: TaskDeletionEffects
}
