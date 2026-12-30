// RFC-724 (RFC-294 W5 step one): Task Execution owns the task workspace reclamation — candidates, the task row's lease, the
// terminal-maintenance claim, the final stamp and recovery. Source Control keeps the physical half (the reclamation
// participant below) and the three phases that read no task state: scratch, orphan worktree and partial clone.

import type { MaintenancePieceFailure } from '@/platform/contracts/maintenanceJob'
import type { RepositoryRef, WorkspaceRef } from '../../domain/workspaceRef'

/**
 * What a reclamation reads of a task workspace (the caller may pass a wider record; the hosted adapter forwards it).
 * RFC-726: the references keep the stored spelling of an unbound workspace (`''`) — the protocol hands the task row's
 * record over as it is (the RFC-724 transcript pins it), so this is the one public record that does not spell it `null`.
 */
export interface TaskWorkspaceReclamationTarget {
  readonly id: string
  readonly spaceKind: string
  readonly repoPath: RepositoryRef | ''
  readonly worktreePath: WorkspaceRef | ''
}

/** What a reclamation reads of one repository mount of a task workspace (stored spelling, as above). */
export interface TaskWorkspaceReclamationMount {
  readonly mountPath: string
  readonly repoPath: RepositoryRef | ''
  readonly worktreePath: WorkspaceRef | ''
}

/** RFC-747: what was found, and the first folder or container that could not be looked into. The others were looked into. */
export interface WorkspaceListing<Found> {
  readonly found: readonly Found[]
  readonly failure?: MaintenancePieceFailure
}

/**
 * The physical half of a task workspace reclamation (the local and hosted adapters implement it). A removal reports whether
 * the directory existed (`false` once nothing is left, so a repeated call converges) and throws on failure, which keeps
 * the caller's claim for recovery.
 */
export interface TaskWorkspaceReclamationParticipant {
  exists(path: WorkspaceRef | ''): boolean | Promise<boolean>
  /** Task ids that still have an isolation container (the hosted adapter remembers the volume each one was seen in). */
  listIsoTaskIds(): WorkspaceListing<string> | Promise<WorkspaceListing<string>>
  removeWorkspace(
    workspace: TaskWorkspaceReclamationTarget,
    repositories: readonly TaskWorkspaceReclamationMount[],
  ): Promise<boolean>
  removeIsoContainer(
    workspace: TaskWorkspaceReclamationTarget | null,
    taskId: string,
  ): Promise<boolean>
  isMerged(worktreePath: WorkspaceRef | '', baseBranch: string, branch: string): Promise<boolean>
}

/** Which of these task ids a task still anchors (Task Execution implements it; bootstrap binds it). */
export interface WorkspaceAnchorQueries {
  anchoredTaskIds(ids: readonly string[]): Promise<ReadonlySet<string>>
}

/** A directory named after a task, wherever it lies (RFC-727: the path is the adapter's reference). */
export interface TaskDirectory {
  readonly taskId: string
  readonly path: WorkspaceRef
}

/** The scratch, orphan-worktree and partial-clone phases' filesystem. */
export interface WorkspaceMaintenanceFilesystem {
  isMaterializingTask(taskId: string): boolean | Promise<boolean>
  listScratchDirectories():
    | WorkspaceListing<TaskDirectory>
    | Promise<WorkspaceListing<TaskDirectory>>
  listWorktreeLeaves(): WorkspaceListing<TaskDirectory> | Promise<WorkspaceListing<TaskDirectory>>
  /** False: too young to be removed. Throws when the directory is still there. */
  removeAgedPath(path: WorkspaceRef, now: number, minAgeMs: number): Promise<boolean>
  runPartialCloneGc(now: number, cloneTimeoutMs: number): Promise<PartialCloneGcReceipt>
}

export interface PartialCloneGcReceipt {
  readonly scanned: number
  readonly removed: number
  /** RFC-747: the first directory that is old enough and could not be removed. */
  readonly failure?: MaintenancePieceFailure
}

/** A deployment's maintenance filesystem: both halves over one adapter (the hosted one shares its observed iso owners). */
export type WorkspaceMaintenanceEffectsFilesystem = WorkspaceMaintenanceFilesystem &
  TaskWorkspaceReclamationParticipant
