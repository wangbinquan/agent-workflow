// RFC-724 (RFC-294 W5 step one) — the ports of the task workspace reclamation protocol
// (`application/taskWorkspacePrune.ts`), moved from source-control `application/ports/workspaceMaintenance.ts`: the task
// rows, mounts and both claims are Task Execution's own (`infrastructure/taskWorkspacePruneStore.ts`, the terminal-
// maintenance persistence); the physical half is Source Control's reclamation participant.
import type { TaskWorkspaceReclamationParticipant } from '@/modules/source-control/public/participants'
import type { RepositoryRef, WorkspaceRef } from '@/modules/source-control/public/types'
import type { MaintenancePieceFailure } from '@/platform/contracts/maintenanceJob'
import type { TerminalMaintenanceStore } from './terminalMaintenanceStore'

export type { TaskWorkspaceReclamationParticipant }

// RFC-726: the stored spelling of an unbound workspace (`''`) is what the reclamation participant receives.
export interface WorkspaceTaskRecord {
  readonly id: string
  readonly status: string
  readonly repoPath: RepositoryRef | ''
  readonly worktreePath: WorkspaceRef | ''
  readonly branch: string
  readonly baseBranch: string
  readonly spaceKind: string
  readonly startedAt: number
  readonly finishedAt: number | null
  readonly workspacePruningAt: number | null
  readonly workspacePruneCause: string | null
  readonly workspacePrunedAt: number | null
  readonly lifecycleEventRevision: number
}

export interface WorkspaceTaskRepositoryRecord {
  readonly mountPath: string
  readonly repoPath: RepositoryRef | ''
  readonly worktreePath: WorkspaceRef | ''
  readonly branch: string
  readonly baseBranch: string
}

export interface WebhookWorkspaceClaimRecord {
  readonly id: string
  readonly workspacePruningAt: number
}

export interface WorkspaceMaintenanceStore {
  listGcCandidates(): Promise<readonly WorkspaceTaskRecord[]>
  listTasks(ids: readonly string[]): Promise<readonly WorkspaceTaskRecord[]>
  listTaskRepositories(taskId: string): Promise<readonly WorkspaceTaskRepositoryRecord[]>
  hasLiveOrRevivableChild(taskId: string): Promise<boolean>
  /** Whether something that this task goes on with lies in the folders of its nodes and nowhere else. */
  needsNodeFolders(taskId: string): Promise<boolean>
  claimWorkspace(taskId: string, now: number): Promise<boolean>
  claimIsoWorkspace(taskId: string, now: number): Promise<boolean>
  reclaimWebhookWorkspace(taskId: string, expectedAt: number, now: number): Promise<boolean>
  finalizeWorkspace(taskId: string, now: number): Promise<boolean>
  releaseIsoClaim(taskId: string, expectedAt?: number): Promise<boolean>
  healMissingWorkspace(
    taskId: string,
    now: number,
    expected: Pick<WorkspaceTaskRecord, 'worktreePath' | 'lifecycleEventRevision'>,
  ): Promise<boolean>
  listStaleWebhookClaims(staleBefore: number): Promise<readonly WebhookWorkspaceClaimRecord[]>
  /** 终态、无 tombstone、也没有在途认领、却仍记着 worktree 路径的任务（RFC-165 之前被 GC 删掉目录的历史行）。 */
  listUnstampedTerminalWorkspaces(): Promise<
    readonly Pick<WorkspaceTaskRecord, 'id' | 'worktreePath' | 'lifecycleEventRevision'>[]
  >
}

/** The terminal-maintenance claim operations the protocol drives (Task Execution's own store). */
export type WorkspaceTerminalMaintenance = Pick<
  TerminalMaintenanceStore,
  'snapshotMembers' | 'claim' | 'transition' | 'complete' | 'listRecoverable'
>

export type TaskWorkspaceGcPhase = 'worktree' | 'iso'

export interface TaskWorkspaceGcInput {
  readonly phase: TaskWorkspaceGcPhase
  readonly activeTaskIds: readonly string[]
  readonly worktreeAutoGc: {
    readonly enabled: boolean
    readonly olderThanDays?: number
    readonly onlyMerged?: boolean
  }
  readonly gitCloneTimeoutMs: number
  readonly now?: number
}

export interface TaskWorkspaceGcReceipt {
  readonly scanned: number
  readonly removed: number
  readonly skipped: number
  /** RFC-747: the first task this phase could not clean up after; it is among the skipped. */
  readonly failure?: MaintenancePieceFailure
}

export interface TaskWorkspaceRecoveryInput {
  readonly activeTaskIds: readonly string[]
  readonly now?: number
  /**
   * RFC-300 webhook-terminal 认领的接管范围：周期 ticker 只接管过期租约（'stale'，默认）；boot 持有
   * 单实例锁且孤儿已收割，接管全部（'all'）。
   */
  readonly webhookClaims?: 'stale' | 'all'
}

export interface TaskWorkspaceRecoveryReceipt {
  readonly completed: number
  readonly failed: number
  readonly skipped: number
  /** RFC-165 R3-2-r4：目录已消失但没有 tombstone 的终态任务补上 workspace_pruned_at 的条数。 */
  readonly healed: number
  /** RFC-747: the first of the failed ones. */
  readonly failure?: MaintenancePieceFailure
}

/** The reclamation's worktree and iso phases and its recovery (the `worktreeGc` / `workspaceRecovery` jobs run them). */
export interface TaskWorkspacePruneCommand {
  runGcPhase(input: TaskWorkspaceGcInput): Promise<TaskWorkspaceGcReceipt>
  recover(input: TaskWorkspaceRecoveryInput): Promise<TaskWorkspaceRecoveryReceipt>
}
