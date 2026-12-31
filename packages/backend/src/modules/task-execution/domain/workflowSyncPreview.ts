// RFC-359 W8 —— 「这个任务同步不了」的预览投影：**一份实现，两个 provider 共用**。
//
// 合一前 `sqliteTaskRouteOperations.ts` 与 `postgresqlTaskRouteOperations.ts` 各揣一份逐字相同的
// `notSyncable`。它是纯投影——只把一个拒绝理由包成 `WorkflowSyncPreview` 的否定形态，不碰数据库、
// 不碰任何方言，两份并存的唯一后果就是「改一份、漂另一份」：往这个投影里加字段时漏改一侧，
// 那一侧的前端会拿到少一个字段的对象，而两条路径各自的用例都还绿着。
//
// 落在 `domain/` 而不是 `infrastructure/`：它的入参与返回值全部来自 `@agent-workflow/shared`
// 的执行合同，没有任何持久化面。
import {
  WorkflowDefinitionSchema,
  allowedFromForTaskEvent,
  emptyWorkflowSyncDiff,
  isTerminalNodeRunStatus,
  migrateWorkflowDefinitionToLatest,
  type NodeRunStatus,
  type NodeRunSyncSummary,
  type Task,
  type TaskStatus,
  type WorkflowDefinition,
  type WorkflowSyncPreview,
} from '@agent-workflow/shared'
import { runsByPlace } from './runsByPlace'
import { isWhereItsNodeRunsNow, type RunWithRound } from './wrapperBody'

/** What the sync summary reads of one node run. */
export interface SyncedNodeRun extends RunWithRound {
  readonly status: string
}

/** 一个不可同步的任务的完整预览：理由是唯一变量，其余字段是这个形态的常量。 */
export function notSyncableWorkflowPreview(
  task: Task,
  reason: WorkflowSyncPreview['reason'],
): WorkflowSyncPreview {
  return {
    syncable: false,
    reason,
    workflowId: task.workflowId,
    workflowName: task.workflowName,
    currentVersion: task.workflowVersion,
    latestVersion: null,
    differs: false,
    invalid: false,
    invalidIssues: [],
    diff: emptyWorkflowSyncDiff(),
  }
}

/**
 * RFC-104 —— 内置工作流永远不能被手动 sync（`POST sync-workflow` 是 403 `builtin-readonly`），
 * 所以预览必须明说 `builtin-workflow`，前端据此**隐藏**同步横幅（Codex impl-gate F4）。
 *
 * 与 `notSyncableWorkflowPreview` 的差别只有 `latestVersion`：这里是知道工作流行的，最新版本号
 * 照常给出，前端仍能显示「上游已到 vN」。合一前只有 SQLite 一侧有这个分支——PostgreSQL 侧压根
 * 不看 `workflows.builtin`，内置工作流的任务在 PG 上拿到的是 `workflow-deleted`（因为可启动性
 * 授权把内置工作流挡了下来，异常被兜成「工作流没了」），横幅内容直接是错的。
 */
export function builtinWorkflowSyncPreview(task: Task, latestVersion: number): WorkflowSyncPreview {
  return { ...notSyncableWorkflowPreview(task, 'builtin-workflow'), latestVersion }
}

/**
 * 可同步判据：**任务状态**在 `sync-workflow` 的允许集内，且工作树还在。两个 provider 共用。
 *
 * 合一前只有 SQLite 的预览走这条判据；PostgreSQL 的预览改看**进程内**活跃表
 * (`activity.isActive`)，于是一个持久化状态是 `running` 的任务（守护进程刚重启、或任务由别的
 * 进程在跑）在 PG 上预览成 `syncable: true`，而同一个请求真点下去，`syncWorkflow` 用的又是
 * 状态判据，稳定 409 `task-not-syncable`：横幅说能同步、按钮必然失败。
 */
export function workflowSyncGateReason(
  input: Readonly<{ status: TaskStatus; worktreeMissing: boolean }>,
): Extract<WorkflowSyncPreview['reason'], 'ok' | 'worktree-missing' | 'task-active'> {
  if (input.worktreeMissing) return 'worktree-missing'
  return allowedFromForTaskEvent({ kind: 'sync-workflow' }).includes(input.status)
    ? 'ok'
    : 'task-active'
}

// RFC-478 —— 以下三件原在 `services/task.ts`，与同步预览的既有判据同处（纯函数）。

/**
 * RFC-109 — parse a task's frozen `workflow_snapshot` (already JSON-decoded into
 * an object by rowToTask, so `unknown` here) into a structured definition, the
 * same schema the scheduler parses at runTask entry. Throws on a corrupt
 * snapshot (an exceptional state for a task that launched successfully).
 */
export function parseSnapshotDefinition(snapshot: unknown): WorkflowDefinition {
  return migrateWorkflowDefinitionToLatest(WorkflowDefinitionSchema.parse(snapshot))
}

/**
 * The statuses in which a wrapper run holds up no sync. One that has finished or failed may still go on with its body, and
 * then its progress is read again (`wrapperBody.ts`). But that compares the structure of the wrapper first: when the sync
 * has changed it, the wrapper starts anew (`wrapperOpening.ts`). Every other run is in the middle of a round.
 */
const WRAPPER_RUN_OVER: ReadonlySet<string> = new Set(['done', 'failed', 'exhausted'])

/**
 * The wrappers in the middle of a round, whose structure a sync must not change (`definition`: the one that they run with).
 * A run with progress that is not over, or a fan-out with a part at work. Only one that the scheduler comes back to: the
 * newest in its place, in the newest runs around it. One in a body that was given up keeps its progress too, and would hold
 * up every sync of the task from then on, also of a finished one.
 */
export function wrappersInTheMiddle(
  runs: readonly SyncedNodeRun[],
  definition: WorkflowDefinition,
): ReadonlySet<string> {
  const placed = runsByPlace(runs)
  const busy = runs.flatMap((run) => {
    if (run.parentNodeRunId !== null)
      return isTerminalNodeRunStatus(run.status as NodeRunStatus)
        ? []
        : (placed.byId(run.parentNodeRunId) ?? [])
    return run.wrapperProgressJson === null || WRAPPER_RUN_OVER.has(run.status) ? [] : run
  })
  return new Set(
    busy
      .filter(
        (run) => placed.newestAt(run) === run && isWhereItsNodeRunsNow(run, placed, definition),
      )
      .map((run) => run.nodeId),
  )
}

/**
 * RFC-109 — assemble the per-node `NodeRunSyncSummary` the sync diff consumes,
 * from a task's node_runs. `hasCompletedRun` / `hasLiveWrapperState` come from
 * the rows alone; `producedPorts` (the preserved run's actual output ports, used
 * only by the preview's data-loss warnings) is supplied by the caller when it
 * has queried node_run_outputs.
 */
export function buildSyncRunSummary(
  runs: readonly SyncedNodeRun[],
  definition: WorkflowDefinition,
  producedPortsByNode?: ReadonlyMap<string, ReadonlySet<string>>,
): Map<string, NodeRunSyncSummary> {
  const completed = new Set(
    runs.filter((r) => r.parentNodeRunId === null && r.status === 'done').map((r) => r.nodeId),
  )
  const liveWrapper = wrappersInTheMiddle(runs, definition)
  const nodeIds = new Set<string>([
    ...runs.map((r) => r.nodeId),
    ...(producedPortsByNode?.keys() ?? []),
  ])
  const out = new Map<string, NodeRunSyncSummary>()
  for (const nodeId of nodeIds) {
    out.set(nodeId, {
      hasCompletedRun: completed.has(nodeId),
      producedPorts: producedPortsByNode?.get(nodeId) ?? new Set<string>(),
      hasLiveWrapperState: liveWrapper.has(nodeId),
    })
  }
  return out
}
