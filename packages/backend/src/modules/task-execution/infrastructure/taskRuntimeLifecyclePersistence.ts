import { resolveTaskExecutionGenerationInTx } from './taskExecutionGeneration'
import { taskAggregateWrite } from './taskDefinitionWriteParticipant'
import { tablesOf, type PersistenceTables } from '@/platform/persistence/sessionTables'
import { taskReadColumns, taskWorkspaceRootMatchesSql } from './taskRepositorySql'
// RFC-359 W4-B1 批 2g —— 任务运行时状态迁移（tasks.status 的 CAS + lifecycle committed event）：一份实现，两个 provider 共用。
// 端口两侧都走统一写事务 + owner 围栏（PG READ COMMITTED：CAS 与围栏都是行级条件 UPDATE）。RFC-733 删掉了
// `taskLifecycle.ts` 里那份只剩一个生产调用方的旧写点（`setTaskStatus` / `trySetTaskStatus`），没有自己事务的写手都走这里。

import { first } from '@/platform/persistence/queryHelpers'

import {
  isTaskWorkspaceUnbound,
  isTerminalTaskStatus,
  type TaskStatus,
} from '@agent-workflow/shared'

import { and, eq, isNull } from 'drizzle-orm'

import type { WorkspacePresenceQueries } from '@/modules/source-control/public/queries'
import type { WorkspaceRef } from '@/modules/source-control/public/types'
import { publishCommittedEventsAfterCommit } from '@/platform/events/committed/runtime'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { driveAsyncProgram } from '@/platform/persistence/transactionProgram'
import { ConflictError, DomainError, NotFoundError } from '@/platform/errors/domainErrors'
import type {
  TaskRuntimeLifecycleMutation,
  TaskRuntimeLifecyclePersistence,
} from '../application/ports/taskRuntimeLifecyclePersistence'
import {
  fenceTaskWrite,
  withTaskExecutionWrite,
  type TaskExecutionTransaction,
} from './ownedTaskExecution'
import { ConcurrentTaskTransition } from './taskLifecycle'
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
  /** RFC-726: the task read's branded root (stored spelling: `''` is unbound). */
  worktreePath: WorkspaceRef | ''
  spaceKind: 'local' | 'scratch' | 'remote' | 'internal' | 'inherited'
  workspacePruningAt: number | null
  workspacePruneCause: TerminalWorkspacePruneCandidate['workspacePruneCause']
  workspacePrunedAt: number | null
  sourceTerminationFence: 'closed' | 'merged' | null
  errorSummary: string | null
  lifecycleEventRevision: number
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
    private readonly workspacePresence: WorkspacePresenceQueries,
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
    if (!input.allowedFrom.includes(from)) {
      throw new ConflictError(
        'illegal-task-transition',
        `task ${input.taskId} status='${from}' not in allowedFrom=[${input.allowedFrom.join(',')}] (${input.reason})`,
      )
    }
    const isRevival =
      input.allowTerminal === true && isTerminalTaskStatus(from) && !isTerminalTaskStatus(input.to)
    if (isRevival) {
      if (snapshot.sourceTerminationFence !== null) {
        throw new ConflictError(
          snapshot.sourceTerminationFence === 'closed'
            ? 'task-source-terminal-closed'
            : 'task-source-terminal-merged',
          `task ${input.taskId} is fenced by an MR/PR ${snapshot.sourceTerminationFence} event; cannot ${input.reason}`,
        )
      }
      if (snapshot.workspacePrunedAt !== null) {
        throw new DomainError(
          'workspace-pruned',
          `task ${input.taskId} workspace was reclaimed by GC; cannot ${input.reason}`,
          'gone',
        )
      }
      if (snapshot.workspacePruningAt !== null) {
        throw new ConflictError(
          'workspace-pruning',
          `task ${input.taskId} workspace is being reclaimed by GC right now; retry after it finishes (${input.reason})`,
        )
      }
      if (
        !isTaskWorkspaceUnbound(snapshot.worktreePath) &&
        !(await this.workspacePresence.exists(snapshot.worktreePath))
      ) {
        const changed = await withTaskExecutionWrite(this.db, async (tx) => {
          await this.fence(tx, input)
          const { tasks } = tablesOf(tx)
          return await tx
            .update(tasks)
            .set({ workspacePrunedAt: input.now })
            .where(
              and(
                eq(tasks.id, input.taskId),
                eq(tasks.status, snapshot.status),
                taskWorkspaceRootMatchesSql(tasks.workspaceRootRef, snapshot.worktreePath),
                eq(tasks.lifecycleEventRevision, snapshot.lifecycleEventRevision),
                isNull(tasks.deletedAt),
                isNull(tasks.sourceTerminationFence),
                isNull(tasks.workspacePruningAt),
                isNull(tasks.workspacePrunedAt),
              ),
            )
            .returning({ id: tasks.id })
        })
        if (changed.length === 0) {
          throw new ConcurrentTaskTransition(input.taskId, input.allowedFrom, input.reason)
        }
        throw new DomainError(
          'workspace-pruned',
          `task ${input.taskId} workspace '${snapshot.worktreePath}' no longer exists (reclaimed before tombstones existed); cannot ${input.reason}`,
          'gone',
        )
      }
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
        isRevival,
        ...(isRevival
          ? {
              expectedLifecycleRevision: snapshot.lifecycleEventRevision,
              expectedWorktreePath: snapshot.worktreePath,
            }
          : {}),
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
          worktreePath: taskReadColumns(this.db).worktreePath,
          spaceKind: taskReadColumns(this.db).spaceKind,
          workspacePruningAt: tasks.workspacePruningAt,
          workspacePruneCause: tasks.workspacePruneCause,
          workspacePrunedAt: tasks.workspacePrunedAt,
          sourceTerminationFence: tasks.sourceTerminationFence,
          errorSummary: tasks.errorSummary,
          lifecycleEventRevision: tasks.lifecycleEventRevision,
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
