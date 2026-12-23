import { resolveTaskExecutionGenerationInTx } from './taskExecutionGeneration'
import { taskAggregateWrite } from './taskDefinitionWriteParticipant'
import { tablesOf, type PersistenceTables } from '@/platform/persistence/sessionTables'
import { taskReadColumns } from './taskRepositorySql'
// RFC-359 W4-B1 批 2g —— 任务运行时状态迁移（tasks.status 的 CAS + lifecycle committed event）：一份实现，两个 provider 共用。
// 端口两侧都走统一写事务 + owner 围栏（PG READ COMMITTED：CAS 与围栏都是行级条件 UPDATE）。RFC-733 删掉了只剩一个生产
// 调用方的旧写点（`setTaskStatus` / `trySetTaskStatus`），没有自己事务的写手都走这里。
//
// RFC-734：这里不把终态任务带回来。带回来的有三处，都不经过这里：续跑（`application/taskResume.ts`）和仓库准备的重试
// （`application/repositoryPreparationRetry.ts`）自己问工作区有没有被回收、来源是不是已经关了（续跑还问目录在不在）；工作组房间
// 里的一条消息、一次交付或一次配置改动也会带回 `interrupted` 的任务（`continueWorkgroupTask`），它只核对状态与修订号，那几件事
// 一直都不问。这个写点里原来另有一份这样的门，生产里没有一个调用方走到它，已删。

import { first } from '@/platform/persistence/queryHelpers'

import { isTerminalTaskStatus, type TaskStatus } from '@agent-workflow/shared'

import { eq } from 'drizzle-orm'

import { publishCommittedEventsAfterCommit } from '@/platform/events/committed/runtime'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { driveAsyncProgram } from '@/platform/persistence/transactionProgram'
import { ConflictError, NotFoundError } from '@/platform/errors/domainErrors'
import type {
  TaskRuntimeLifecycleMutation,
  TaskRuntimeLifecyclePersistence,
} from '../application/ports/taskRuntimeLifecyclePersistence'
import {
  fenceTaskWrite,
  withTaskExecutionWrite,
  type TaskExecutionTransaction,
} from './ownedTaskExecution'
import { ConcurrentTaskTransition } from '../domain/concurrentTaskTransition'
import { appendTaskLifecycleTransitionCommittedEvent } from './taskLifecycleCommittedEvents'
import {
  taskLifecycleWriteSequence,
  type TaskLifecycleWriteInput,
} from './taskLifecycleWriteSequence'
import type { TerminalWorkspacePruneCandidate } from '../domain/terminalWorkspacePrune'
import {
  resolveTerminalWorkspacePruneDecision,
  type TerminalWorkspacePrunePolicy,
} from './terminalWorkspacePrune'

type LifecycleRow = Readonly<{
  status: TaskStatus
  spaceKind: 'local' | 'scratch' | 'remote' | 'internal' | 'inherited'
  workspacePruningAt: number | null
  workspacePruneCause: TerminalWorkspacePruneCandidate['workspacePruneCause']
  workspacePrunedAt: number | null
  errorSummary: string | null
}>

type TaskRuntimeLifecycleWriteInput = Omit<
  TaskLifecycleWriteInput<TaskExecutionTransaction>,
  'extra' | 'onTransitionTx'
> &
  Readonly<{
    extra?: TaskRuntimeLifecycleMutation &
      Partial<
        Pick<
          PersistenceTables['tasks']['$inferInsert'],
          'sourceTerminationFence' | 'sourceTerminationEffectRev'
        >
      >
    onTransitionTx?: (
      ...args: Parameters<
        NonNullable<TaskLifecycleWriteInput<TaskExecutionTransaction>['onTransitionTx']>
      >
    ) => Promise<void>
  }>

/** Async interpretation of the shared physical CAS and event sequence. Named atoms own
 * validation and the transaction; companions run after the CAS, before its
 * event is appended. A CAS miss returns null before any companion runs, while
 * companion failures propagate so the enclosing transaction rolls back. */
export async function writeTaskRuntimeLifecycleInTx(
  tx: TaskExecutionTransaction,
  input: TaskRuntimeLifecycleWriteInput,
) {
  return driveAsyncProgram(
    taskLifecycleWriteSequence(tx, input, appendTaskLifecycleTransitionCommittedEvent),
    (step) => step(),
  )
}

export class DrizzleTaskRuntimeLifecyclePersistence implements TaskRuntimeLifecyclePersistence {
  constructor(
    private readonly db: PersistenceDb,
    /** RFC-534: the session's terminal workspace prune policy. */
    private readonly terminalWorkspacePrune: TerminalWorkspacePrunePolicy,
  ) {}

  async trySet(input: Parameters<TaskRuntimeLifecyclePersistence['trySet']>[0]): Promise<boolean> {
    try {
      await this.set(input)
      return true
    } catch (error) {
      if (error instanceof ConflictError || error instanceof NotFoundError) return false
      throw error
    }
  }

  /** Provider-private composition hook for named cross-context atoms. The
   * application port never receives this transaction callback. */
  async trySetWithGuard(
    input: Parameters<TaskRuntimeLifecyclePersistence['trySet']>[0],
    guard: (tx: TaskExecutionTransaction) => Promise<void>,
  ): Promise<boolean> {
    try {
      await this.set(input, guard)
      return true
    } catch (error) {
      if (error instanceof ConflictError || error instanceof NotFoundError) return false
      throw error
    }
  }

  private async set(
    input: Parameters<TaskRuntimeLifecyclePersistence['trySet']>[0],
    guard?: (tx: TaskExecutionTransaction) => Promise<void>,
  ): Promise<void> {
    const snapshot = await this.load(input.taskId)
    const from = snapshot.status
    if (isTerminalTaskStatus(from) && input.allowTerminal !== true) {
      throw new ConflictError(
        'illegal-task-transition',
        `task ${input.taskId} is terminal ('${from}'); refuse to overwrite (${input.reason})`,
      )
    }
    if (isTerminalTaskStatus(from) && !isTerminalTaskStatus(input.to)) {
      throw new ConflictError(
        'illegal-task-transition',
        `task ${input.taskId} is terminal ('${from}'); only a continuation admits it again, not a write to '${input.to}' (${input.reason})`,
      )
    }
    if (!input.allowedFrom.includes(from)) {
      throw new ConflictError(
        'illegal-task-transition',
        `task ${input.taskId} status='${from}' not in allowedFrom=[${input.allowedFrom.join(',')}] (${input.reason})`,
      )
    }
    const prune = await resolveTerminalWorkspacePruneDecision(
      this.terminalWorkspacePrune,
      {
        taskId: input.taskId,
        spaceKind: snapshot.spaceKind,
        workspacePruningAt: snapshot.workspacePruningAt,
        workspacePruneCause: snapshot.workspacePruneCause,
        workspacePrunedAt: snapshot.workspacePrunedAt,
      },
      input.to,
    )
    const result = await withTaskExecutionWrite(this.db, async (tx) => {
      await this.fence(tx, input)
      await taskAggregateWrite.lockTaskAggregateRoot(tx, input.taskId)
      await guard?.(tx)
      if (input.executionGeneration)
        await resolveTaskExecutionGenerationInTx(tx, input.taskId, input.executionGeneration)
      const changed = await writeTaskRuntimeLifecycleInTx(tx, {
        ...input,
        from,
        workspacePruneDecision: prune,
        previousErrorSummary: snapshot.errorSummary,
      })
      if (changed === null) {
        throw new ConcurrentTaskTransition(input.taskId, input.allowedFrom, input.reason)
      }
      return changed.eventRef === null ? [] : [changed.eventRef]
    })
    await publishCommittedEventsAfterCommit(this.db, result)
  }

  private async load(taskId: string): Promise<LifecycleRow> {
    const { tasks } = tablesOf(this.db)
    const row = await first(
      this.db
        .select({
          status: tasks.status,
          spaceKind: taskReadColumns(this.db).spaceKind,
          workspacePruningAt: tasks.workspacePruningAt,
          workspacePruneCause: tasks.workspacePruneCause,
          workspacePrunedAt: tasks.workspacePrunedAt,
          errorSummary: tasks.errorSummary,
        })
        .from(tasks)
        .where(eq(tasks.id, taskId))
        .limit(1),
    )
    if (row === undefined) throw new NotFoundError('task-not-found', `task ${taskId} not found`)
    return { ...row, status: row.status as TaskStatus }
  }

  private async fence(
    tx: TaskExecutionTransaction,
    input: Parameters<TaskRuntimeLifecyclePersistence['trySet']>[0],
  ): Promise<void> {
    // 围栏规则两引擎同一（ownedTaskExecution）：显式上下文 > 环境上下文 > 无主围栏。
    await fenceTaskWrite(tx, {
      taskId: input.taskId,
      context: input.executionContext,
      now: input.now,
    })
  }
}
