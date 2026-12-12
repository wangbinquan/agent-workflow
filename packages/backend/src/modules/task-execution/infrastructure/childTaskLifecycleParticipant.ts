import { databaseSessionFor } from '@/platform/persistence/databaseTransaction'
import { taskAggregateWrite } from './taskDefinitionWriteParticipant'
import { resolveTaskExecutionGenerationInTx } from './taskExecutionGeneration'
import type { HistoryRestrictionPort } from '@/platform/contracts/historyRestriction'
import type { NodeRunCheckpointSnapshot } from '../application/ports/nodeRunQueries'
import { assertTaskHistoryExecutableInTx } from './taskRecoveryOperations'
import { createRunSelectionReader } from './runSelection/table/reader'
import { createNodeRunQueries } from './nodeRunQueries'
import { tablesOf, type PersistenceTables } from '@/platform/persistence/sessionTables'
import { taskReadColumns } from './taskRepositorySql'
// RFC-349 — PostgreSQL task continuation/cascade control.  Admission, intent
// minting and lifecycle events commit atomically; native-session fencing and
// git rollback complete before the replacement driver can touch a workspace.

import type { WorkspacePresenceQueries } from '@/modules/source-control/public/queries'

import {
  REPO_PREP_NODE_ID,
  RESUMABLE_TASK_STATUSES,
  WorkflowDefinitionSchema,
  isSingleRootRepository,
  isTaskWorkspaceUnbound,
  migrateWorkflowDefinitionToLatest,
  parseTriggerContextJson,
  taskWorkspacePhase,
  type TaskStatus,
} from '@agent-workflow/shared'
import { and, eq, isNotNull, isNull, sql } from 'drizzle-orm'
import { ulid } from 'ulid'
import { shouldRebuildWorkspaceProfiles } from '../domain/executionIntent'

import { publishCommittedEventsAfterCommit } from '@/platform/events/committed/runtime'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { assertTriggerPreflight } from '@/modules/resource-catalog/public/queries'
import { loadRollbackTargetFrom, rollbackNodeRunWorktrees } from './nodeRollback'
import { snapshotMissingDetail } from '../domain/nodeRunRollbackOutcome'
import {
  ConflictError,
  DomainError,
  NotFoundError,
  ValidationError,
} from '@/platform/errors/domainErrors'
import { createLogger } from '@/platform/logging/logger'
import {
  killStaleRunProcessTree,
  type StaleRunKillOutcome,
} from '@/platform/execution/local/process'
import type {
  RepositoryPreparationStepOutcome,
  TaskDriveContext,
} from '../application/drive/taskDriveCoordinator'
import {
  TASK_RESUME_FAILURE,
  type TaskDriveCoordinatorFactory,
} from '../application/drive/taskDriveCoordinatorFactory'
import {
  resolveTaskDriveConfig,
  type TaskDriveCompletionMode,
} from '../application/drive/taskDriveTypes'
import type { RuntimeSessionLeaseOperations } from '../application/ports/runtimeSessionLeaseOperations'
import type { TaskExecutionPersistence } from '../application/ports/taskExecutionPersistence'
import type {
  ActiveTaskExecutionParticipant,
  ChildTaskLifecycleParticipant,
} from '../application/ports/taskExecutionRuntimeParticipants'
import type { TaskExecutionTopologyLogger } from '../application/ports/taskExecutionTopology'
import { selectResumeRollbackTargets } from '../application/resumeRollbackTargets'
import type { ProviderTaskExecutionModule } from './taskExecutionModule'
import { assertTaskOwnerlessTx } from './ownedTaskExecution'
import { submitTaskContinuation } from './taskContinuationAdmission'
import { appendTaskLifecycleTransitionCommittedEvent } from './taskLifecycleCommittedEvents'
import { withSerializableTaskExecution } from './taskLifecycleTransaction'
import { DrizzleTaskRollbackQueries } from './taskRollbackQueries'
import type { TaskCommandContext } from '../application/ports/taskCommandContext'
import { taskCommandEventIdentity } from '../application/taskCommandContext'
import { cancelTaskProjection } from '../application/taskCancel'
import { createTaskCancelDependencies } from './taskCancelStore'

const log = createLogger('task-execution.postgresql-child-lifecycle')

type ResumeRun = NodeRunCheckpointSnapshot

type ResumeTask = Readonly<{
  id: string
  status: TaskStatus
  lifecycleEventRevision: number
  parentTaskId: string | null
  parentNodeRunId: string | null
  workflowSnapshot: string
  refClosureJson: string | null
  triggerContextJson: string | null
  worktreePath: string
  workspacePruningAt: number | null
  workspacePrunedAt: number | null
  sourceTerminationFence: 'closed' | 'merged' | null
}>

/**
 * RFC-359 AC-1（第 12 刀）—— 两个 provider 在子任务生命周期上**唯一**的差异面。
 *
 * 三格说的是同一件事：「这台部署里，谁在跑、怎么认领、怎么请它停」。
 *   · `coordinatorFactory`：RFC-386 会话工厂持有生命周期，SQLite 绑进程级单例的
 *     同步认领（`createDatabaseTaskDriverLifecyclePort`），PostgreSQL 绑持久化租约（`claimPersisted`）；
 *   · `activity`：准入门读的「进程内是不是已经有人在跑」；
 *   · `stop`：取消要用的停机票据面（取票 / 请求停 / 等停）。
 *
 * 此前这三格是由 `executionModule` + `finalizeWorkspace` 在**工厂里现拼**的，于是拼法
 * （= 认领策略）被锁死在 PostgreSQL 那一侧，SQLite 只能另写一份参与者。端口化之后拼法由
 * 组合根决定，参与者自己不再有任何引擎判断——`server.ts` 那条**不装配完整 runtime** 的路
 * 也接得上同一份实现。
 *
 * ⚠️ `stop` **按名字抓会抓错**：参与者工厂输入里那个 `runtimeRegistry` 是
 * `platform/runtime-registry` 的**运行时档案**注册表（`getRuntime(name)`），与这里要的
 * **任务驱动**注册表同名不同物。RFC-388 两个部署都交执行绑定的 `module.runtimeRegistry`。
 */
export interface ChildTaskLifecycleRuntimePorts {
  readonly coordinatorFactory: TaskDriveCoordinatorFactory
  readonly activity: ActiveTaskExecutionParticipant
  readonly stop: ProviderTaskExecutionModule['runtimeRegistry']
}

export interface ChildTaskLifecycleDependencies extends ChildTaskLifecycleRuntimePorts {
  readonly historyRestrictions: HistoryRestrictionPort
  readonly workspacePresence: WorkspacePresenceQueries
  readonly db: PersistenceDb
  readonly persistence: TaskExecutionPersistence
  readonly runtimeSessionLeases: RuntimeSessionLeaseOperations
  readonly log: TaskExecutionTopologyLogger
}

/**
 * RFC-359 AC-1（第 10 刀）—— `resume` 这条路**唯一**需要的依赖面。
 *
 * 比上面那份参与者依赖窄两样，而且窄得有道理：
 *   · `executionModule` 只被两处用到——准入门里的「进程内是不是已经有人在跑」，
 *     以及生命周期端口的认领。前者收成 `activity` 端口（第 5 刀立的那个，
 *     两个引擎各自注入自己的注册表）；后者由 `coordinatorFactory` 持有的生命周期承担。
 *   · `finalizeWorkspace` 同理，由会话工厂持有的生命周期使用。
 *
 * 工厂持有的 `lifecycle` 正是**两个引擎唯一真差异**的容身处：SQLite 走进程级单例的同步认领
 * （`createDatabaseTaskDriverLifecyclePort`），PostgreSQL 走持久化租约认领
 * （`claimPersisted`）。那是两种部署形态的真实差别、不是欠账，所以它该是端口而不是分支。
 * 收窄之后 `server.ts` 那条**不装配完整 runtime** 的路也接得上同一份实现
 *（与第 9 刀给 `retry` 做的收窄同形）。
 */
export interface TaskResumeDependencies {
  readonly historyRestrictions: HistoryRestrictionPort
  readonly workspacePresence: WorkspacePresenceQueries
  readonly db: PersistenceDb
  readonly persistence: TaskExecutionPersistence
  readonly runtimeSessionLeases: RuntimeSessionLeaseOperations
  readonly log: TaskExecutionTopologyLogger
  readonly activity: ActiveTaskExecutionParticipant
  readonly coordinatorFactory: TaskDriveCoordinatorFactory
}

/** Internal command identity supplied by a durable business owner. The guard
 * must verify that owner's actor, reservation and immutable request in this
 * transaction, on both first admission and replay. A browser id is not proof.
 * It must perform database work only; serializable transactions can retry. */
export interface DurableTaskResumeCommand {
  readonly intentId: string
  assertCurrent(tx: PersistenceDb): Promise<void>
  admitted(tx: PersistenceDb, intentId: string): Promise<void>
}

export interface PreparedTaskResume {
  readonly taskId: string
  readonly intentId: string
  readonly state: PersistenceTables['taskExecutionIntents']['$inferSelect']['state']
}

async function readResumeIntent(
  db: PersistenceDb,
  taskId: string,
  intentId: string,
): Promise<PreparedTaskResume | null> {
  const { taskExecutionIntents } = tablesOf(db)
  const [row] = await db
    .select()
    .from(taskExecutionIntents)
    .where(eq(taskExecutionIntents.id, intentId))
    .limit(1)
  if (!row) return null
  let payload: unknown
  try {
    payload = JSON.parse(row.payloadJson)
  } catch {
    throw new ConflictError('resume-command-conflict', 'resume command payload is invalid')
  }
  if (
    row.taskId !== taskId ||
    row.kind !== 'resume' ||
    payload === null ||
    typeof payload !== 'object' ||
    Array.isArray(payload) ||
    Object.keys(payload).sort().join(',') !== 'event,v' ||
    (payload as { v?: unknown }).v !== 1 ||
    (payload as { event?: unknown }).event !== 'resume'
  )
    throw new ConflictError('resume-command-conflict', 'command identity belongs to another action')
  return { taskId, intentId, state: row.state }
}

function validateFrozenTrigger(task: ResumeTask): void {
  const source = parseTriggerContextJson(task.triggerContextJson)
  try {
    const workflow = migrateWorkflowDefinitionToLatest(
      WorkflowDefinitionSchema.parse(JSON.parse(task.workflowSnapshot)),
    )
    assertTriggerPreflight({ root: workflow, closureJson: task.refClosureJson, source })
  } catch (error) {
    // Preserve the legacy recovery posture for historical corrupt snapshots;
    // trigger failures from a valid frozen snapshot remain authoritative.
    if (error instanceof ValidationError && error.code.startsWith('trigger-')) throw error
  }
}

async function loadResumeTask(db: PersistenceDb, taskId: string): Promise<ResumeTask> {
  const { tasks } = tablesOf(db)
  const row = (
    await db
      .select({
        id: tasks.id,
        status: tasks.status,
        lifecycleEventRevision: tasks.lifecycleEventRevision,
        parentTaskId: tasks.parentTaskId,
        parentNodeRunId: taskReadColumns(db).parentNodeRunId,
        workflowSnapshot: taskReadColumns(db).workflowSnapshot,
        refClosureJson: taskReadColumns(db).refClosureJson,
        triggerContextJson: taskReadColumns(db).triggerContextJson,
        worktreePath: taskReadColumns(db).worktreePath,
        workspacePruningAt: tasks.workspacePruningAt,
        workspacePrunedAt: tasks.workspacePrunedAt,
        sourceTerminationFence: tasks.sourceTerminationFence,
      })
      .from(tasks)
      .where(eq(tasks.id, taskId))
      .limit(1)
  )[0]
  if (row === undefined) throw new NotFoundError('task-not-found', `task '${taskId}' not found`)
  return { ...row, status: row.status as TaskStatus }
}

async function assertResumeBusinessAdmission(
  dependencies: Pick<TaskResumeDependencies, 'db' | 'activity'>,
  task: ResumeTask,
): Promise<void> {
  if (dependencies.activity.isActive(task.id)) {
    throw new ConflictError(
      'task-not-resumable',
      `task '${task.id}' is actively running (scheduler attached); cannot resume`,
    )
  }
  if (!RESUMABLE_TASK_STATUSES.includes(task.status)) {
    throw new ConflictError(
      'task-not-resumable',
      `task '${task.id}' is ${task.status}; only [${RESUMABLE_TASK_STATUSES.join('/')}] tasks can resume`,
    )
  }
  if (task.parentTaskId !== null && task.parentNodeRunId !== null) {
    const { nodeRuns } = tablesOf(dependencies.db)

    const parent = (
      await dependencies.db
        .select({ status: nodeRuns.status })
        .from(nodeRuns)
        .where(eq(nodeRuns.id, task.parentNodeRunId))
        .limit(1)
    )[0]
    if (
      parent !== undefined &&
      ['done', 'failed', 'canceled', 'interrupted', 'exhausted'].includes(parent.status)
    ) {
      throw new ConflictError(
        'call-row-finalized',
        `task '${task.id}' is a child execution whose call node run already settled ('${parent.status}'); resume the parent's call node instead`,
      )
    }
  }
  validateFrozenTrigger(task)
}

/** Recovery can check the same business rules before a paused platform volume
 * is made runnable. This read-only preflight deliberately does not probe files;
 * ordinary resume still verifies real workspace presence before admission. */
export async function assertResumeTaskBusinessAdmission(
  dependencies: Pick<TaskResumeDependencies, 'db' | 'activity'>,
  taskId: string,
): Promise<void> {
  await assertResumeBusinessAdmission(dependencies, await loadResumeTask(dependencies.db, taskId))
}

async function assertResumeAdmission(
  dependencies: TaskResumeDependencies,
  task: ResumeTask,
): Promise<void> {
  await assertResumeBusinessAdmission(dependencies, task)

  const { nodeRuns } = tablesOf(dependencies.db)

  const hasRepoPrepRow =
    (
      await dependencies.db
        .select({ id: nodeRuns.id })
        .from(nodeRuns)
        .where(and(eq(nodeRuns.taskId, task.id), eq(nodeRuns.nodeId, REPO_PREP_NODE_ID)))
        .limit(1)
    )[0] !== undefined
  const phase = taskWorkspacePhase({
    worktreePath: task.worktreePath,
    workspacePruningAt: task.workspacePruningAt,
    workspacePrunedAt: task.workspacePrunedAt,
    hasRepoPrepRow,
  })
  if (phase === 'preparing') {
    throw new ConflictError(
      'task-repo-prep-incomplete',
      `task '${task.id}' has no worktree yet; retry repository preparation instead of resume`,
    )
  }
  if (phase === 'pruning') {
    throw new ConflictError(
      'workspace-pruning',
      `task '${task.id}' workspace is being reclaimed by GC`,
    )
  }
  if (
    phase === 'pruned' ||
    isTaskWorkspaceUnbound(task.worktreePath) ||
    !(await dependencies.workspacePresence.exists(task.worktreePath))
  ) {
    throw new DomainError(
      'task-worktree-missing',
      `task '${task.id}' worktree is unavailable; cannot resume`,
      'gone',
    )
  }
  const rollbackTarget = await new DrizzleTaskRollbackQueries(dependencies.db).load(task.id)
  if (
    rollbackTarget !== null &&
    !isSingleRootRepository(rollbackTarget.repositories.map((repo) => repo.mountPath)) &&
    rollbackTarget.repositories.length > 0
  ) {
    let remainingWorkspace = false
    for (const repository of rollbackTarget.repositories) {
      if (await dependencies.workspacePresence.exists(repository.worktreePath)) {
        remainingWorkspace = true
        break
      }
    }
    if (!remainingWorkspace) {
      throw new DomainError(
        'task-worktree-missing',
        `task '${task.id}' has no remaining repository worktree; cannot resume`,
        'gone',
      )
    }
  }
  if (task.sourceTerminationFence !== null) {
    throw new ConflictError(
      task.sourceTerminationFence === 'closed'
        ? 'task-source-terminal-closed'
        : 'task-source-terminal-merged',
      `task '${task.id}' is fenced by an MR/PR ${task.sourceTerminationFence} event`,
    )
  }
}

async function admitResume(
  dependencies: TaskResumeDependencies,
  task: ResumeTask,
  actorUserId: string | undefined,
  command?: DurableTaskResumeCommand,
  context?: TaskCommandContext,
): Promise<PreparedTaskResume> {
  // RFC-663: a resume a task command caused takes the command's operation id as its intent, so the resume generation's
  // `operation_ref` links the node runs it re-executes to the request (one context per command call). A durable
  // command keeps its own intent; an internal resume (no context) mints one.
  const intentId = command?.intentId ?? context?.operation.operationId ?? ulid()
  const now = Date.now()
  const result = await withSerializableTaskExecution(dependencies.db, async (tx) => {
    await assertTaskHistoryExecutableInTx(tx, dependencies.historyRestrictions, 'resume', task.id)
    if (command) {
      await command.assertCurrent(tx)
      const previous = await readResumeIntent(tx, task.id, intentId)
      if (previous) return { prepared: previous, eventRefs: [] }
    }
    await assertTaskOwnerlessTx(tx, task.id)
    await taskAggregateWrite.lockTaskAggregateRoot(tx, task.id)
    await resolveTaskExecutionGenerationInTx(tx, task.id, {
      kind: 'operation',
      cause: 'resume',
      operationRef: intentId,
    })
    const { tasks } = tablesOf(tx)
    const changed = await tx
      .update(tasks)
      .set({
        status: 'pending',
        finishedAt: null,
        errorSummary: null,
        errorMessage: null,
        failedNodeId: null,
        lifecycleEventRevision: sql`${tasks.lifecycleEventRevision} + 1`,
      })
      .where(
        and(
          eq(tasks.id, task.id),
          eq(tasks.status, task.status),
          eq(tasks.lifecycleEventRevision, task.lifecycleEventRevision),
          isNull(tasks.workspacePruningAt),
          isNull(tasks.workspacePrunedAt),
          isNull(tasks.sourceTerminationFence),
        ),
      )
      .returning({ lifecycleEventRevision: tasks.lifecycleEventRevision })
    const row = changed[0]
    if (row === undefined) {
      throw new ConflictError(
        'task-not-resumable',
        `task '${task.id}' changed state while admitting resume`,
      )
    }
    const submitted = await submitTaskContinuation(tx, {
      taskId: task.id,
      intentId,
      kind: 'resume',
      source: actorUserId === undefined ? 'internal' : 'rest',
      actorUserId: actorUserId ?? null,
      payload: { v: 1, event: 'resume' },
      now,
      advanceOperationGeneration: true,
    })
    if (submitted.intentId !== intentId)
      throw new ConflictError('resume-command-conflict', 'another continuation won admission')
    await command?.admitted(tx, intentId)
    const identity = taskCommandEventIdentity(context)
    const eventRef = await appendTaskLifecycleTransitionCommittedEvent(tx, {
      taskId: task.id,
      lifecycleRevision: row.lifecycleEventRevision,
      previousStatus: task.status,
      status: 'pending',
      errorSummary: null,
      occurredAt: now,
      ...(identity === undefined ? {} : { identity }),
    })
    return {
      prepared: { taskId: task.id, intentId, state: submitted.state },
      eventRefs: eventRef === null ? [] : [eventRef],
    }
  })
  await publishCommittedEventsAfterCommit(dependencies.db, result.eventRefs)
  return result.prepared
}

async function markUnsafeResume(
  dependencies: TaskResumeDependencies,
  input: {
    readonly taskId: string
    readonly nodeRunId: string
    readonly nodeId: string
    readonly executionContext: Parameters<
      TaskExecutionPersistence['runtimeLifecycle']['trySet']
    >[0]['executionContext']
    readonly code: 'snapshot-lost' | 'live-child-survived'
    readonly detail: string
  },
): Promise<never> {
  const now = Date.now()
  await dependencies.persistence.runtimeLifecycle.trySet({
    taskId: input.taskId,
    to: 'failed',
    allowedFrom: ['pending'],
    extra: {
      finishedAt: now,
      errorSummary: input.code,
      errorMessage: input.detail,
      failedNodeId: input.nodeId,
    },
    ...(input.executionContext === undefined ? {} : { executionContext: input.executionContext }),
    now,
    reason: `resumeTask:${input.code}`,
  })
  await dependencies.persistence.recoveryAdministration.recordEvent({
    id: ulid(),
    taskId: input.taskId,
    nodeRunId: input.nodeRunId,
    actor: 'system',
    kind: input.code,
    reason: input.detail,
    beforeJson: JSON.stringify({ status: 'pending' }),
    afterJson: JSON.stringify({ status: 'failed' }),
    createdAt: now,
  })
  throw new ConflictError(input.code, input.detail)
}

async function reapRun(
  dependencies: TaskResumeDependencies,
  input: {
    readonly taskId: string
    readonly run: ResumeRun
    readonly heldLease: boolean
    readonly executionContext: Parameters<
      TaskExecutionPersistence['runtimeLifecycle']['trySet']
    >[0]['executionContext']
  },
): Promise<void> {
  const outcome: StaleRunKillOutcome = await killStaleRunProcessTree(input.run)
  if (outcome === 'killed') {
    dependencies.log.warn('stale runtime child reaped before task resume', {
      taskId: input.taskId,
      nodeRunId: input.run.id,
      pid: input.run.pid,
    })
  }
  const unsafe = input.heldLease
    ? outcome !== 'not-alive' && outcome !== 'killed'
    : outcome === 'kill-failed'
  if (unsafe) {
    await markUnsafeResume(dependencies, {
      taskId: input.taskId,
      nodeRunId: input.run.id,
      nodeId: input.run.nodeId,
      executionContext: input.executionContext,
      code: 'live-child-survived',
      detail: `node_run ${input.run.id} child reap could not be proven (${outcome}, pid ${input.run.pid ?? '?'}); refusing workspace rollback`,
    })
  }
  if (
    input.heldLease &&
    (await dependencies.runtimeSessionLeases.repairAfterOrphanReap(input.run.id)) !== 1
  ) {
    await markUnsafeResume(dependencies, {
      taskId: input.taskId,
      nodeRunId: input.run.id,
      nodeId: input.run.nodeId,
      executionContext: input.executionContext,
      code: 'live-child-survived',
      detail: `node_run ${input.run.id} retained a native runtime session lease after reap`,
    })
  }
}

async function rollbackForResume(
  dependencies: TaskResumeDependencies,
  input: {
    readonly taskId: string
    readonly executionContext: Parameters<
      TaskExecutionPersistence['runtimeLifecycle']['trySet']
    >[0]['executionContext']
  },
): Promise<void> {
  const rollbackTarget = await loadRollbackTargetFrom(
    new DrizzleTaskRollbackQueries(dependencies.db),
    input.taskId,
  )
  if (rollbackTarget === null) {
    throw new NotFoundError('task-not-found', `task '${input.taskId}' not found`)
  }
  const { runtimeSessionLeases } = tablesOf(dependencies.db)
  const { runs, rollbackRuns } = await databaseSessionFor(dependencies.db).snapshotRead(
    async (tx) => {
      const runs = await createNodeRunQueries(tx).listWithCheckpoints({ taskId: input.taskId })
      const rollbackRuns = await selectResumeRollbackTargets(
        runs,
        createRunSelectionReader(tx),
        input.taskId,
      )
      return { runs, rollbackRuns }
    },
  )

  // Held native sessions are fenced even when their run is not one of the
  // top-level rollback rows (for example a nested framework child).
  const held = await dependencies.db
    .select({ nodeRunId: runtimeSessionLeases.leaseNodeRunId })
    .from(runtimeSessionLeases)
    .where(
      and(
        eq(runtimeSessionLeases.taskId, input.taskId),
        isNotNull(runtimeSessionLeases.leaseNodeRunId),
      ),
    )
  const heldIds = new Set(held.flatMap((row) => (row.nodeRunId === null ? [] : [row.nodeRunId])))
  for (const nodeRunId of heldIds) {
    const run = runs.find((candidate) => candidate.id === nodeRunId)
    if (run === undefined) {
      return await markUnsafeResume(dependencies, {
        taskId: input.taskId,
        nodeRunId,
        nodeId: '(missing)',
        executionContext: input.executionContext,
        code: 'live-child-survived',
        detail: `native runtime session owner node_run ${nodeRunId} is missing`,
      })
    }
    await reapRun(dependencies, {
      taskId: input.taskId,
      run,
      heldLease: true,
      executionContext: input.executionContext,
    })
  }

  for (const run of rollbackRuns) {
    const outcome = await rollbackNodeRunWorktrees(
      rollbackTarget,
      run.rollback,
      { checkOnly: true },
      log,
    )
    const missing = snapshotMissingDetail(outcome)
    if (missing !== null) {
      await markUnsafeResume(dependencies, {
        taskId: input.taskId,
        nodeRunId: run.id,
        nodeId: run.nodeId,
        executionContext: input.executionContext,
        code: 'snapshot-lost',
        detail: `node_run ${run.id} pre-snapshot is missing: ${missing}`,
      })
    }
  }
  for (const run of rollbackRuns) {
    if (!heldIds.has(run.id)) {
      await reapRun(dependencies, {
        taskId: input.taskId,
        run,
        heldLease: false,
        executionContext: input.executionContext,
      })
    }
  }
  for (const run of rollbackRuns) {
    const outcome = await rollbackNodeRunWorktrees(rollbackTarget, run.rollback, {}, log)
    const missing = snapshotMissingDetail(outcome)
    if (missing !== null) {
      await markUnsafeResume(dependencies, {
        taskId: input.taskId,
        nodeRunId: run.id,
        nodeId: run.nodeId,
        executionContext: input.executionContext,
        code: 'snapshot-lost',
        detail: `node_run ${run.id} pre-snapshot is missing: ${missing}`,
      })
    }
  }
}

/**
 * Provider-neutral child lifecycle participant using session drive profiles.  It is also safe for
 * daemon auto-resume of a root task: the child-only parent-row guard is simply
 * skipped when the task has no parent.
 */
export function createChildTaskLifecycleParticipant(
  dependencies: ChildTaskLifecycleDependencies,
): ChildTaskLifecycleParticipant {
  return Object.freeze({
    // RFC-692: the cancel is task-execution's application use case (`application/taskCancel.ts`) over its store
    // (`infrastructure/taskCancelStore.ts`), built here on the participant's handle, session persistence and task driver
    // registry; the member's signature and its callers are unchanged.
    async cancel(input: Parameters<ChildTaskLifecycleParticipant['cancel']>[0]) {
      await cancelTaskProjection(
        createTaskCancelDependencies({
          db: dependencies.db,
          persistence: dependencies.persistence,
          stop: dependencies.stop,
        }),
        input.taskId,
        input.cause,
        {},
        input.context,
      )
    },
    async resume(
      input: Parameters<ChildTaskLifecycleParticipant['resume']>[0],
      topology: Parameters<ChildTaskLifecycleParticipant['resume']>[1],
    ) {
      await resumeTaskProjection(
        {
          db: dependencies.db,
          historyRestrictions: dependencies.historyRestrictions,
          persistence: dependencies.persistence,
          runtimeSessionLeases: dependencies.runtimeSessionLeases,
          workspacePresence: dependencies.workspacePresence,
          log: dependencies.log,
          // 「进程内是不是已经有人在跑」：PostgreSQL 读注入的 `executionModule.runtimeRegistry`，
          // RFC-388：两个部署都读执行模块的运行注册表。
          // 同一个角色、两份注册表——正是 `activity` 这个端口存在的理由。
          activity: dependencies.activity,
          coordinatorFactory: dependencies.coordinatorFactory,
        },
        input,
        topology,
      )
    },
  })
}

/**
 * RFC-359 AC-1（第 10 刀）—— `resume` 的**唯一**实现，两个 provider 共用。
 *
 * 等价性由 `rfc359-w10-resume-admission-parity` 的九格对拍作证（合并前实测：八格逐字相同，
 * 第九格是「工作区回收中」的归因差异，合并收敛到本实现这一侧——它说得出「正在被 GC 回收」，
 * 退役那份只能给一个听起来像永久性的 `task-not-resumable`）。
 */
export interface TaskResumeProjectionOptions {
  readonly completionMode?: TaskDriveCompletionMode
  readonly command?: DurableTaskResumeCommand
  /** A durable recovery owner can checkpoint the existing rollback before a
   * platform operation. Reentry must consult that checkpoint before invoking
   * rollback again; it must never rewind a workspace with a successor writer. */
  readonly continuation?: {
    prepare(
      context: TaskDriveContext,
      rollback: () => Promise<void>,
    ): Promise<RepositoryPreparationStepOutcome>
    /** Runs in the background drive body, after the admission response. This
     * lets a recovery consumer obtain the platform receipt without deadlocking
     * on the engine waiting for that same receipt. */
    ready(context: TaskDriveContext): Promise<RepositoryPreparationStepOutcome>
  }
}

/** The normal command and hosted recovery use the same admission CAS and
 * continuation intent. Admission can be projected with a remote receipt, then
 * driven after commit; a lost notification can use the same saved intent id. */
export async function prepareResumeTaskProjection(
  dependencies: TaskResumeDependencies,
  input: Parameters<ChildTaskLifecycleParticipant['resume']>[0],
  command?: DurableTaskResumeCommand,
): Promise<PreparedTaskResume> {
  if (command) {
    if (command.intentId.length === 0 || command.intentId.length > 256)
      throw new ConflictError('resume-command-conflict', 'resume command identity is invalid')
    const previous = await withSerializableTaskExecution(dependencies.db, async (tx) => {
      await assertTaskHistoryExecutableInTx(
        tx,
        dependencies.historyRestrictions,
        'resume',
        input.taskId,
      )
      await command.assertCurrent(tx)
      return readResumeIntent(tx, input.taskId, command.intentId)
    })
    if (previous) return previous
  }
  // RFC-359 AC-1（第 10 刀漏掉、第 11 刀补回）——**两阶段停机：先等上一任 driver settle**。
  //
  // 上一任 driver 的运行时已经停了，但库里的 owner 行 / intent 还在转移中时，直接准入会撞
  // `assertTaskOwnerlessTx`。退役那份（`resumeKick`）进门第一件事就是等这个 settle；
  // 合并时漏了，于是「守护进程重启后 resume」在**机器忙**的时候随机报 owner 冲突——
  // 本机总是绿（settle 早就完成了），CI 上偶发红（`rfc294-task-execution-compat-oracles` 的
  // 「daemon shutdown … resume owns a fresh generation」实撞）。
  //
  // 这类「本机绿、CI 偶红」的时序缺口最容易被当成 flaky 重跑掉，所以判据要**钉在依赖面上**：
  // `activity.awaitReleasedSettled` 是端口，两个组合根各交各的真实现，不许再交空桩。
  await dependencies.activity.awaitReleasedSettled(input.taskId)
  const task = await loadResumeTask(dependencies.db, input.taskId)
  try {
    await assertResumeAdmission(dependencies, task)
  } catch (error) {
    // Another delivery can commit this exact command between the initial
    // lookup and the preflight read. It is a replay, not a fresh resume of a
    // task that has already become pending/running.
    if (command) {
      const previous = await withSerializableTaskExecution(dependencies.db, async (tx) => {
        await command.assertCurrent(tx)
        return readResumeIntent(tx, input.taskId, command.intentId)
      })
      if (previous) return previous
    }
    throw error
  }
  return admitResume(dependencies, task, input.runtime.actorUserId, command, input.context)
}

export async function drivePreparedTaskResume(
  dependencies: TaskResumeDependencies,
  input: Parameters<ChildTaskLifecycleParticipant['resume']>[0],
  topology: Parameters<ChildTaskLifecycleParticipant['resume']>[1],
  prepared: PreparedTaskResume,
  options: TaskResumeProjectionOptions = {},
): Promise<void> {
  if (
    prepared.taskId !== input.taskId ||
    (options.command && options.command.intentId !== prepared.intentId)
  )
    throw new ConflictError(
      'resume-command-conflict',
      'resume command identity changed before drive',
    )
  const admitted = await withSerializableTaskExecution(dependencies.db, async (tx) => {
    await options.command?.assertCurrent(tx)
    return readResumeIntent(tx, input.taskId, prepared.intentId)
  })
  if (!admitted)
    throw new ConflictError('resume-command-conflict', 'resume command was not admitted')
  if (!['pending', 'claimed'].includes(admitted.state)) return
  // A duplicate notification must not wait on the very driver whose platform
  // receipt the recovery consumer is about to publish.
  if (dependencies.activity.isActive(input.taskId)) return
  const task = await loadResumeTask(dependencies.db, input.taskId)
  const continuation = options.continuation
  const coordinator = dependencies.coordinatorFactory.coordinatorFor({
    ...(task.parentTaskId === null
      ? {}
      : { runConfig: { kind: 'inherit-parent' as const, parent: input.runtime.runConfig } }),
    failure: TASK_RESUME_FAILURE,
    admittedContinuation: {
      async run(context) {
        const rollback = () =>
          rollbackForResume(dependencies, {
            taskId: input.taskId,
            executionContext: context.execution,
          })
        if (continuation) return continuation.prepare(context, rollback)
        await rollback()
        return { kind: 'ready' as const }
      },
    },
    engine:
      continuation === undefined
        ? topology.schedulerDriver
        : {
            ...topology.schedulerDriver,
            async drive(request) {
              const {
                taskId,
                executionContext,
                signal,
                ensureWorkspaceProfiles: _workspaceProfiles,
                ...runConfig
              } = request
              const readiness = await continuation.ready({
                taskId,
                // readResumeIntent above accepts only a durable resume intent.
                intentKind: 'resume',
                execution: executionContext,
                signal,
                runtime: {
                  ...resolveTaskDriveConfig(runConfig),
                  ensureWorkspaceProfiles: shouldRebuildWorkspaceProfiles('resume'),
                },
              })
              if (readiness.kind !== 'ready' || request.signal.aborted) return
              await topology.schedulerDriver.drive(request)
            },
          },
  })
  await coordinator.submit({
    taskId: input.taskId,
    intentId: admitted.intentId,
    completionMode: options.completionMode ?? 'background',
  })
}

export async function resumeTaskProjection(
  dependencies: TaskResumeDependencies,
  input: Parameters<ChildTaskLifecycleParticipant['resume']>[0],
  topology: Parameters<ChildTaskLifecycleParticipant['resume']>[1],
  options: TaskResumeProjectionOptions = {},
): Promise<void> {
  const prepared = await prepareResumeTaskProjection(dependencies, input, options.command)
  await drivePreparedTaskResume(dependencies, input, topology, prepared, options)
}
