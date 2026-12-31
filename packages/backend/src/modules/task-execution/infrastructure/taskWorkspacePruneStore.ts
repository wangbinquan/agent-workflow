// RFC-724 (RFC-294 W5 step one) — the reclamation protocol's store over Task Execution's own task rows, mounts and lease
// columns (`taskWorkspaceMaintenanceStore.ts`), moved verbatim from source-control `infrastructure/
// workspaceMaintenanceStore.ts` (it reached the same SQL through two composition-required ports). The record mapping and
// its field order are unchanged: the hosted adapter forwards the record to the task-image helper as it is.
import { WORKSPACE_PRUNING_LEASE_MS } from '../domain/taskWorkspacePrunePlan'
import type {
  WorkspaceMaintenanceStore,
  WorkspaceTaskRecord,
} from '../application/ports/taskWorkspacePrune'
import type {
  TaskWorkspaceGcQueries,
  TaskWorkspacePruneCommands,
  WorkspaceGcTask,
} from '../application/ports/taskWorkspaceMaintenance'

function taskRecord(task: WorkspaceGcTask): WorkspaceTaskRecord {
  return {
    id: task.taskId,
    status: task.status,
    spaceKind: task.spaceKind,
    worktreePath: task.workspaceRootRef ?? '',
    ...task.primary,
    startedAt: task.startedAt,
    finishedAt: task.finishedAt,
    workspacePruningAt: task.prune.pruningAt,
    workspacePruneCause: task.prune.cause,
    workspacePrunedAt: task.prune.prunedAt,
    lifecycleEventRevision: task.lifecycleRevision,
  }
}

export class TaskWorkspacePruneStore implements WorkspaceMaintenanceStore {
  constructor(private readonly rows: TaskWorkspaceGcQueries & TaskWorkspacePruneCommands) {}
  async listGcCandidates() {
    return (await this.rows.listGcCandidates()).map(taskRecord)
  }
  async listTasks(ids: readonly string[]) {
    return (await this.rows.listTasks(ids)).map(taskRecord)
  }
  listTaskRepositories(taskId: string) {
    return this.rows.listMounts(taskId)
  }
  hasLiveOrRevivableChild(taskId: string) {
    return this.rows.hasLiveOrRevivableChild(taskId)
  }
  hasWrapperToTakeUp(taskId: string) {
    return this.rows.hasWrapperToTakeUp(taskId)
  }
  claimWorkspace(taskId: string, now: number) {
    return this.rows.claim(taskId, now, now - WORKSPACE_PRUNING_LEASE_MS)
  }
  claimIsoWorkspace(taskId: string, now: number) {
    return this.rows.claimIsolation(taskId, now)
  }
  reclaimWebhookWorkspace(taskId: string, expectedAt: number, now: number) {
    return this.rows.reclaimWebhook(taskId, expectedAt, now)
  }
  finalizeWorkspace(taskId: string, now: number) {
    return this.rows.finalize(taskId, now)
  }
  releaseIsoClaim(taskId: string, expectedAt?: number) {
    return this.rows.releaseIsolation(taskId, expectedAt)
  }
  healMissingWorkspace(
    taskId: string,
    now: number,
    expected: Pick<WorkspaceTaskRecord, 'worktreePath' | 'lifecycleEventRevision'>,
  ) {
    return this.rows.healMissing(taskId, now, {
      workspaceRootRef: expected.worktreePath,
      lifecycleRevision: expected.lifecycleEventRevision,
    })
  }
  async listStaleWebhookClaims(staleBefore: number) {
    return (await this.rows.listStaleWebhookClaims(staleBefore)).map((row) => ({
      id: row.taskId,
      workspacePruningAt: row.pruningAt,
    }))
  }
  async listUnstampedTerminalWorkspaces() {
    return (await this.rows.listUnstampedTerminalWorkspaces()).map((row) => ({
      id: row.taskId,
      worktreePath: row.workspaceRootRef,
      lifecycleEventRevision: row.lifecycleRevision,
    }))
  }
}
