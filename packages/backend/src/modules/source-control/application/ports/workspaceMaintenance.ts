// RFC-724 (RFC-294 W5 step one): Task Execution owns the task workspace reclamation — candidates, the task row's lease, the
// terminal-maintenance claim, the final stamp and recovery. Source Control keeps the physical half (the reclamation
// participant below) and the three phases that read no task state: scratch, orphan worktree and partial clone.

/** What a reclamation reads of a task workspace (the caller may pass a wider record; the hosted adapter forwards it). */
export interface TaskWorkspaceReclamationTarget {
  readonly id: string
  readonly spaceKind: string
  readonly repoPath: string
  readonly worktreePath: string
}

/** What a reclamation reads of one repository mount of a task workspace. */
export interface TaskWorkspaceReclamationMount {
  readonly mountPath: string
  readonly repoPath: string
  readonly worktreePath: string
}

/**
 * The physical half of a task workspace reclamation (the local and hosted adapters implement it). A removal reports whether
 * the directory existed (`false` once nothing is left, so a repeated call converges) and throws on failure, which keeps
 * the caller's claim for recovery.
 */
export interface TaskWorkspaceReclamationParticipant {
  exists(path: string): boolean | Promise<boolean>
  /** Task ids that still have an isolation container (the hosted adapter remembers the volume each one was seen in). */
  listIsoTaskIds(): readonly string[] | Promise<readonly string[]>
  removeWorkspace(
    workspace: TaskWorkspaceReclamationTarget,
    repositories: readonly TaskWorkspaceReclamationMount[],
  ): Promise<boolean>
  removeIsoContainer(
    workspace: TaskWorkspaceReclamationTarget | null,
    taskId: string,
  ): Promise<boolean>
  isMerged(worktreePath: string, baseBranch: string, branch: string): Promise<boolean>
}

/** Which of these task ids a task still anchors (Task Execution implements it; bootstrap binds it). */
export interface WorkspaceAnchorQueries {
  anchoredTaskIds(ids: readonly string[]): Promise<ReadonlySet<string>>
}

/** The scratch, orphan-worktree and partial-clone phases' filesystem. */
export interface WorkspaceMaintenanceFilesystem {
  isMaterializingTask(taskId: string): boolean | Promise<boolean>
  listScratchDirectories():
    | readonly { readonly taskId: string; readonly path: string }[]
    | Promise<readonly { readonly taskId: string; readonly path: string }[]>
  listWorktreeLeaves():
    | readonly { readonly taskId: string; readonly path: string }[]
    | Promise<readonly { readonly taskId: string; readonly path: string }[]>
  removeAgedPath(path: string, now: number, minAgeMs: number): Promise<boolean>
  runPartialCloneGc(
    now: number,
    cloneTimeoutMs: number,
  ): Promise<{
    readonly scanned: number
    readonly removed: number
  }>
}

/** A deployment's maintenance filesystem: both halves over one adapter (the hosted one shares its observed iso owners). */
export type WorkspaceMaintenanceEffectsFilesystem = WorkspaceMaintenanceFilesystem &
  TaskWorkspaceReclamationParticipant
