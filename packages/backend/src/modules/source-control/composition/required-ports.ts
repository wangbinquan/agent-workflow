import type { PersistenceDb, PersistenceTx } from '@/platform/persistence/persistenceDb'

// RFC-395 II-b O1: source-control owns the task facts its maintenance needs.
export interface WorkspaceGcTask {
  readonly taskId: string
  readonly status: string
  readonly spaceKind: string
  readonly workspaceRootRef: string | null
  readonly primary: {
    readonly repoPath: string
    readonly branch: string
    readonly baseBranch: string
  }
  readonly startedAt: number
  readonly finishedAt: number | null
  readonly prune: {
    readonly pruningAt: number | null
    readonly cause: string | null
    readonly prunedAt: number | null
  }
  readonly lifecycleRevision: number
}

export interface WorkspaceGcMount {
  readonly mountPath: string
  readonly repoPath: string
  readonly worktreePath: string
  readonly branch: string
  readonly baseBranch: string
}

export interface WorkspaceGcTaskPort {
  listGcCandidates(): Promise<readonly WorkspaceGcTask[]>
  listTasks(taskIds: readonly string[]): Promise<readonly WorkspaceGcTask[]>
  listMounts(taskId: string): Promise<readonly WorkspaceGcMount[]>
  existingTaskIds(taskIds: readonly string[]): Promise<ReadonlySet<string>>
  hasLiveOrRevivableChild(taskId: string): Promise<boolean>
  listStaleWebhookClaims(
    staleBefore: number,
  ): Promise<readonly { taskId: string; pruningAt: number }[]>
  listUnstampedTerminalWorkspaces(): Promise<
    readonly { taskId: string; workspaceRootRef: string; lifecycleRevision: number }[]
  >
}

export interface TaskWorkspacePruneParticipant {
  claim(taskId: string, now: number, staleClaimBefore: number): Promise<boolean>
  claimIsolation(taskId: string, now: number): Promise<boolean>
  reclaimWebhook(taskId: string, expectedPruningAt: number, now: number): Promise<boolean>
  finalize(taskId: string, now: number): Promise<boolean>
  releaseIsolation(taskId: string, expectedPruningAt?: number): Promise<boolean>
  healMissing(
    taskId: string,
    now: number,
    expected: { workspaceRootRef: string; lifecycleRevision: number },
  ): Promise<boolean>
}

export interface CachedRepositoryTaskUsagePort {
  referencedAmong(
    cachedRepoIds: readonly string[],
  ): Promise<{ readonly mounted: ReadonlySet<string>; readonly requestedOnly: ReadonlySet<string> }>
  countTaskReferences(cachedRepoIds: readonly string[]): Promise<ReadonlyMap<string, number>>
}

export interface TaskRepositorySourceRecords {
  readonly requested: readonly {
    taskId: string
    repoUrl: string | null
    cachedRepoId: string | null
  }[]
  readonly mounts: readonly {
    taskId: string
    ordinal: number
    repoUrl: string | null
    cachedRepoId: string | null
    submoduleInitError: string | null
  }[]
}

export interface TaskRepositorySourceSealingParticipant {
  updateRequestedSource(
    taskId: string,
    patch: { repoUrl?: string | null; cachedRepoId?: string | null },
  ): Promise<void>
  updateMount(
    taskId: string,
    ordinal: number,
    patch: {
      repoUrl?: string | null
      cachedRepoId?: string | null
      submoduleInitError?: string | null
    },
  ): Promise<void>
}

export interface TaskRepositorySourceSealingPort {
  listSources(): Promise<TaskRepositorySourceRecords>
  readonly participant: (tx: PersistenceTx) => TaskRepositorySourceSealingParticipant
}

/** RFC-660: a scheduled task as the repository workspace reads it. */
export interface RepositoryWorkspaceScheduleRow {
  readonly id: string
  readonly name: string
  readonly launchPayload: string
  readonly enabled: boolean
}

/**
 * RFC-660 (RFC-294 S17 batch 7): integration's scheduled tasks — which repositories and groups they reference, the
 * credential sealing's payload rewrite and the group delete's disable. Integration owns `scheduled_tasks`; the store calls
 * the factory with the handle it holds (its transaction for the two writes). What a payload references stays here.
 */
export interface RepositoryWorkspaceSchedules {
  launchPayloads(): Promise<readonly string[]>
  schedules(): Promise<readonly RepositoryWorkspaceScheduleRow[]>
  /** Enabled schedules whose payload contains `needle` (case-insensitive; a candidate filter). */
  enabledSchedulesContaining(needle: string): Promise<readonly RepositoryWorkspaceScheduleRow[]>
  rewriteLaunchPayload(id: string, launchPayload: string): Promise<void>
  disable(ids: readonly string[], lastError: string): Promise<void>
}

/**
 * RFC-660 (RFC-294 S17 batch 7): memory's repo-group scoped memories — live memories per group scope and, in the group
 * delete's transaction, archiving the group's. Memory owns `memories`; the store passes the handle it holds.
 */
export interface RepositoryGroupMemories {
  /** `'all'`: every repo-group scope with live memories (callers look counts up by the groups they list). */
  scopeCounts(groupIds: readonly string[] | 'all'): Promise<ReadonlyMap<string, number>>
  archiveGroupScope(groupId: string): Promise<number>
}

export interface RepositoryWorkspaceTaskPorts {
  readonly taskUsage: CachedRepositoryTaskUsagePort
  readonly sourceSealing: TaskRepositorySourceSealingPort
  /** RFC-660: integration's scheduled tasks (bootstrap binds the factory). */
  readonly schedules: (db: PersistenceDb) => RepositoryWorkspaceSchedules
  /** RFC-660: memory's repo-group scoped memories (bootstrap binds the factory). */
  readonly groupMemories: (db: PersistenceDb) => RepositoryGroupMemories
}
