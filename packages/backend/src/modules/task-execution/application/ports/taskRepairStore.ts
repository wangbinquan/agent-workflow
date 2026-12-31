// RFC-675 (RFC-294 S15 batch 2) — the rows lifecycle repair reads and writes in Task Execution's own tables: the alert,
// the task, its node runs, the repair audit and the alert's resolution. The repair use case (`application/taskRepair.ts`)
// decides; `infrastructure/taskRepairStore.ts` holds the statements (moved verbatim from
// `infrastructure/taskRouteRepairOperations.ts`). Status writes do not come through here: the task and node-run CAS
// stay on `TaskExecutionPersistence` (`runtimeLifecycle.trySet`, `nodeRuns.set / transition`).
import type { NodeRunStatus, TaskStatus, TaskWorkgroupConfig } from '@agent-workflow/shared'
import type { WorkspaceRef } from '@/modules/source-control/public/types'
import type { TaskDefinitionSubject } from '../../domain/taskSubject'

/** A `lifecycle_alerts` row as stored (`detail` is the raw JSON text; rule and severity are not narrowed yet). */
export interface RepairAlertRow {
  readonly id: string
  readonly taskId: string
  readonly rule: string
  readonly severity: string
  readonly detail: string
  readonly detectedAt: number
  readonly resolvedAt: number | null
}

export interface RepairTask extends TaskDefinitionSubject {
  readonly workflowId: string
  readonly sourceAgentName?: string | null
  readonly sourceAgentId?: string | null
  readonly codeRoundId?: string | null
  readonly id: string
  readonly status: TaskStatus
  readonly workflowSnapshot: string
  readonly worktreePath: WorkspaceRef | ''
  readonly workgroupId: string | null
  readonly workgroupConfig: TaskWorkgroupConfig | null
}

export interface RepairNodeRun {
  readonly seq: number
  readonly id: string
  readonly taskId: string
  readonly nodeId: string
  readonly status: NodeRunStatus
  /** The run of the wrapper this one was run in; null = outside every wrapper. */
  readonly containerRunId: string | null
  readonly iteration: number
  readonly reviewIteration: number
  readonly shardKey: string | null
}

/** The four fields U1 orders the duplicated active runs by. */
export interface RepairNodeRunState {
  readonly id: string
  readonly nodeId: string
  readonly seq: number
  readonly status: NodeRunStatus
}

/** One `lifecycle_repair_audit` row, before its persisted encoding (the store keeps the automatic S4 history format). */
export interface RepairAuditRecord {
  readonly id: string
  readonly alert: Readonly<{
    id: string
    taskId: string
    rule: string
    detail: Readonly<Record<string, unknown>>
  }>
  readonly optionId: string
  readonly actorUserId: string | null
  readonly before: Readonly<Record<string, unknown>>
  readonly after: Readonly<Record<string, unknown>>
  readonly outcome: 'success' | 'preflight-stale' | 'apply-failed'
  readonly outcomeMessage?: string
  readonly appliedAt: number
}

export interface TaskRepairStore {
  /** The alert row by id, or undefined. */
  findAlert(alertId: string): Promise<RepairAlertRow | undefined>
  /** The task's definition subject, status and workspace, or undefined. */
  findTask(taskId: string): Promise<RepairTask | undefined>
  findNodeRun(taskId: string, nodeRunId: string): Promise<RepairNodeRun | null>
  listNodeRuns(taskId: string): Promise<readonly RepairNodeRun[]>
  /** The task's runs among `nodeRunIds` (U1: the alert's duplicated runs). */
  listNodeRunStates(
    taskId: string,
    nodeRunIds: readonly string[],
  ): Promise<readonly RepairNodeRunState[]>
  /** The node's latest run (by seq) with its persisted isolation workspace — S1's wrapper lineage. */
  latestRunWorkspace(
    taskId: string,
    nodeId: string,
  ): Promise<Readonly<{ id: string; isoWorktreePath?: WorkspaceRef | null }> | undefined>
  writeAudit(record: RepairAuditRecord): Promise<void>
  /** The task's open alerts, oldest first. */
  openAlerts(taskId: string): Promise<readonly Readonly<{ id: string; rule: string }>[]>
  /** Resolves the alert if it is still open, and tells the task's fact sink that its facts changed. */
  resolveAlert(
    input: Readonly<{ taskId: string; alertId: string; resolvedAt: number }>,
  ): Promise<void>
}
