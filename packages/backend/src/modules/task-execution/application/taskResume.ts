// RFC-694 (RFC-294 S15 batch 9) — the task resume, moved verbatim from `infrastructure/childTaskLifecycleParticipant.ts`
// (HEAD c5d064a: `resumeTaskProjection`, `prepareResumeTaskProjection`, `drivePreparedTaskResume` and their private
// helpers) over its ports (`application/ports/taskResume.ts`; the statements, the runner, the sessions, the effects and the
// publication are in `infrastructure/taskContinuationStore.ts`). The participant's `resume` member calls it over the
// store's lazy dependency factory; the `children` port and every caller are unchanged. The durable command option
// (`DurableTaskResumeCommand`, which no caller ever passed) and the unreferenced `assertResumeTaskBusinessAdmission` are
// deleted rather than moved.
import {
  RESUMABLE_TASK_STATUSES,
  WorkflowDefinitionSchema,
  isSingleRootRepository,
  isTaskWorkspaceUnbound,
  migrateWorkflowDefinitionToLatest,
  parseTriggerContextJson,
  taskWorkspacePhase,
  type TaskStatus,
} from '@agent-workflow/shared'
import { ulid } from 'ulid'
import { workspaceRefOrNull } from '@/modules/source-control/public/types'
import { assertTriggerPreflight } from '@/modules/resource-catalog/public/queries'
import {
  ConflictError,
  DomainError,
  NotFoundError,
  ValidationError,
} from '@/platform/errors/domainErrors'
import { shouldRebuildWorkspaceProfiles } from '../domain/executionIntent'
import { snapshotMissingDetail } from '../domain/nodeRunRollbackOutcome'
import type {
  RepositoryPreparationStepOutcome,
  TaskDriveContext,
} from './drive/taskDriveCoordinator'
import { TASK_RESUME_FAILURE } from './drive/taskDriveCoordinatorFactory'
import { resolveTaskDriveConfig, type TaskDriveCompletionMode } from './drive/taskDriveTypes'
import type { NodeRunCheckpointSnapshot } from './ports/nodeRunQueries'
import type { TaskCommandContext } from './ports/taskCommandContext'
import type { TaskExecutionPersistence } from './ports/taskExecutionPersistence'
import type { ChildTaskLifecycleParticipant } from './ports/taskExecutionRuntimeParticipants'
import type {
  PreparedTaskResume,
  TaskContinuationAdmissionSession,
  TaskResumeDependencies,
  TaskResumeTaskRow,
} from './ports/taskResume'
import type { TaskRouteKillOutcome } from './ports/taskRouteCommands'
import { selectResumeRollbackTargets } from './resumeRollbackTargets'
import { taskCommandEventIdentity } from './taskCommandContext'
import { assertTaskHistoryExecutable } from './taskHistoryExecutable'

type ResumeRun = NodeRunCheckpointSnapshot

type ResumeTask = Readonly<Omit<TaskResumeTaskRow, 'status'> & { status: TaskStatus }>

async function readResumeIntent(
  session: Pick<TaskContinuationAdmissionSession, 'findIntent'>,
  taskId: string,
  intentId: string,
): Promise<PreparedTaskResume | null> {
  const [row] = await session.findIntent(intentId)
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

async function loadResumeTask(
  reads: TaskResumeDependencies['reads'],
  taskId: string,
): Promise<ResumeTask> {
  const row = (await reads.findTask(taskId))[0]
  if (row === undefined) throw new NotFoundError('task-not-found', `task '${taskId}' not found`)
  return { ...row, status: row.status as TaskStatus }
}

async function assertResumeBusinessAdmission(
  dependencies: Pick<TaskResumeDependencies, 'reads' | 'activity'>,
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
    const parent = (await dependencies.reads.callRowStatus(task.parentNodeRunId))[0]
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

/**
 * The workspace can carry a continuation: prepared, and neither reclaimed, being reclaimed nor gone from disk. Reads only.
 * The resume asks it before its admission; a node retry and a workflow sync hand over to a resume and ask it before their first
 * write (`assertResumableWorkspace`), so that a refusal leaves the task as it was.
 */
async function assertWorkspaceAvailable(
  dependencies: Pick<TaskResumeDependencies, 'reads' | 'workspacePresence'>,
  task: ResumeTask,
): Promise<void> {
  const hasRepoPrepRow =
    (await dependencies.reads.findRepositoryPreparationRun(task.id))[0] !== undefined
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
  const rollbackTarget = await dependencies.reads.rollbackTargetSnapshot(task.id)
  if (
    rollbackTarget !== null &&
    !isSingleRootRepository(rollbackTarget.repositories.map((repo) => repo.mountPath)) &&
    rollbackTarget.repositories.length > 0
  ) {
    let remainingWorkspace = false
    for (const repository of rollbackTarget.repositories) {
      // RFC-726: the public signature spells an unbound reference `null`.
      if (
        await dependencies.workspacePresence.exists(workspaceRefOrNull(repository.worktreePath))
      ) {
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
}

/** The resume's workspace gate alone, for the commands that end in a resume. */
export async function assertResumableWorkspace(
  dependencies: Pick<TaskResumeDependencies, 'reads' | 'workspacePresence'>,
  taskId: string,
): Promise<void> {
  await assertWorkspaceAvailable(dependencies, await loadResumeTask(dependencies.reads, taskId))
}

async function assertResumeAdmission(
  dependencies: TaskResumeDependencies,
  task: ResumeTask,
): Promise<void> {
  await assertResumeBusinessAdmission(dependencies, task)
  await assertWorkspaceAvailable(dependencies, task)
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
  context?: TaskCommandContext,
): Promise<PreparedTaskResume> {
  // RFC-663: a resume a task command caused takes the command's operation id as its intent, so the resume generation's
  // `operation_ref` links the node runs it re-executes to the request (one context per command call). An internal
  // resume (no context) mints one.
  const intentId = context?.operation.operationId ?? ulid()
  const now = Date.now()
  const result = await dependencies.transactions.serializable(async (session) => {
    await assertTaskHistoryExecutable(session, 'resume', task.id)
    await session.assertOwnerless(task.id)
    await session.lockTaskAggregate(task.id)
    await session.openOperationGeneration(task.id, {
      kind: 'operation',
      cause: 'resume',
      operationRef: intentId,
    })
    const changed = await session.admitResume({
      taskId: task.id,
      expectedStatus: task.status,
      expectedLifecycleRevision: task.lifecycleEventRevision,
    })
    const row = changed[0]
    if (row === undefined) {
      throw new ConflictError(
        'task-not-resumable',
        `task '${task.id}' changed state while admitting resume`,
      )
    }
    const submitted = await session.submitContinuation({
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
    const identity = taskCommandEventIdentity(context)
    const eventRef = await session.appendLifecycleTransition({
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
  await dependencies.publishAfterCommit(result.eventRefs)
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
  const outcome: TaskRouteKillOutcome = await dependencies.effects.killRunProcessTree(input.run)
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
  const rollbackTarget = await dependencies.effects.loadRollbackTarget(input.taskId)
  if (rollbackTarget === null) {
    throw new NotFoundError('task-not-found', `task '${input.taskId}' not found`)
  }
  const { runs, rollbackRuns } = await dependencies.transactions.snapshotRead(async (session) => {
    const runs = await session.listRunsWithCheckpoints(input.taskId)
    const rollbackRuns = await selectResumeRollbackTargets(
      runs,
      session.runSelection(),
      input.taskId,
    )
    return { runs, rollbackRuns }
  })

  // Held native sessions are fenced even when their run is not one of the
  // top-level rollback rows (for example a nested framework child).
  const held = await dependencies.reads.listHeldLeaseRuns(input.taskId)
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
    const outcome = await dependencies.effects.checkRollbackBaseline(rollbackTarget, run)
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
    const outcome = await dependencies.effects.rollbackRunWorktrees(rollbackTarget, run)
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
 * RFC-359 AC-1（第 10 刀）—— `resume` 的**唯一**实现，两个 provider 共用。
 *
 * 等价性由 `rfc359-w10-resume-admission-parity` 的九格对拍作证（合并前实测：八格逐字相同，
 * 第九格是「工作区回收中」的归因差异，合并收敛到本实现这一侧——它说得出「正在被 GC 回收」，
 * 退役那份只能给一个听起来像永久性的 `task-not-resumable`）。
 */
export interface TaskResumeProjectionOptions {
  readonly completionMode?: TaskDriveCompletionMode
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
 * driven after commit. */
export async function prepareResumeTaskProjection(
  dependencies: TaskResumeDependencies,
  input: Parameters<ChildTaskLifecycleParticipant['resume']>[0],
): Promise<PreparedTaskResume> {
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
  const task = await loadResumeTask(dependencies.reads, input.taskId)
  await assertResumeAdmission(dependencies, task)
  return admitResume(dependencies, task, input.runtime.actorUserId, input.context)
}

export async function drivePreparedTaskResume(
  dependencies: TaskResumeDependencies,
  input: Parameters<ChildTaskLifecycleParticipant['resume']>[0],
  topology: Parameters<ChildTaskLifecycleParticipant['resume']>[1],
  prepared: PreparedTaskResume,
  options: TaskResumeProjectionOptions = {},
): Promise<void> {
  if (prepared.taskId !== input.taskId)
    throw new ConflictError(
      'resume-command-conflict',
      'resume command identity changed before drive',
    )
  const admitted = await dependencies.transactions.serializable(async (session) => {
    return readResumeIntent(session, input.taskId, prepared.intentId)
  })
  if (!admitted)
    throw new ConflictError('resume-command-conflict', 'resume command was not admitted')
  if (!['pending', 'claimed'].includes(admitted.state)) return
  // A duplicate notification must not wait on the very driver whose platform
  // receipt the recovery consumer is about to publish.
  if (dependencies.activity.isActive(input.taskId)) return
  const task = await loadResumeTask(dependencies.reads, input.taskId)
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
  const prepared = await prepareResumeTaskProjection(dependencies, input)
  await drivePreparedTaskResume(dependencies, input, topology, prepared, options)
}
