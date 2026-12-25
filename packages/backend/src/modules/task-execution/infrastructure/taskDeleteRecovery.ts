import { tablesOf } from '@/platform/persistence/sessionTables'
// RFC-359 W1-T7c —— 任务删除认领的崩溃恢复：**一份**实现，两个引擎共用。
//
// 此前 `services/taskDelete.ts` 的 `recoverInterruptedTaskDeletes` 形参是 `LegacySqliteTaskDatabase`，
// 事务体用 dbTxSync + SQLite 递归 CTE，认领推进走 SQLite 同步 store——PostgreSQL daemon 就算修好
// 启动序列也接不上：一次 daemon 崩溃留下的 delete 认领在 PG 上永远没人续做，成员任务永久占位
// （dual-provider-parity-audit-2026-09-04 T7c）。这里按 `PersistenceDb` +
// `TerminalMaintenanceStore` 端口重写一次；级联树用 parent_task_id 的 BFS（与 snapshotTree 同形），
// 事务开头锁认领行（PG `FOR UPDATE`，SQLite no-op）。清理计划的解析与磁盘清理是纯 I/O，随之搬入。

import { isTerminalTaskStatus, type TaskStatus } from '@agent-workflow/shared'
import { asc, eq, inArray, sql } from 'drizzle-orm'
import type {
  TaskDeletionContentEffects,
  TaskDeletionEffects,
} from '../application/ports/taskDeletionContentEffects'
import {
  requireTaskDeletionContentEffects,
  requireTaskDeletionEffects,
} from '../application/taskDeletionEffects'

import { databaseSessionFor, engineOf } from '@/platform/persistence/databaseTransaction'
import type { PersistenceDb, PersistenceTx } from '@/platform/persistence/persistenceDb'
import type { TaskExecutionPermitRegistry } from '../application/ports/taskExecutionPermits'
import type { TaskDeletionCollaborationInTx } from '../application/ports/taskDeletionCollaboration'
import type { TaskDeletionObservationPort } from '../application/ports/taskStatisticsProjection'
import { ConflictError } from '@/platform/errors/domainErrors'
import { createLogger, type Logger } from '@/platform/logging/logger'
import { DrizzleTerminalMaintenancePersistence } from './terminalMaintenancePersistence'
import type { TasksListRealtimeTopic } from './realtimeTopics'
import type { TerminalMaintenanceClaim } from '../domain/ownership'
import type { MaintenanceMemberSnapshot } from '../domain/terminalMaintenance'
// RFC-692: the cleanup plan's types are the deletion's domain (`application/taskDeletion.ts` builds the plan).
import type { DeleteCleanupPlanV2, DeleteWorktreeTarget } from '../domain/taskDeleteCleanupPlan'
import {
  assertTerminalMaintenanceClaimTx,
  transitionTerminalMaintenanceClaimTx,
} from './terminalMaintenanceClaim'

const log = createLogger('task-delete')

export interface DeleteRecoveryResult {
  readonly completed: readonly string[]
  readonly cleanupPending: readonly string[]
  readonly recoveryRequired: readonly string[]
}

export function parseDeleteCleanupPlan(
  value: string,
  members: readonly MaintenanceMemberSnapshot[],
  /** RFC-526: the deployment's deletion content effects (required; recovery passes its selection's). */
  content: TaskDeletionContentEffects,
): DeleteCleanupPlanV2 | null {
  requireTaskDeletionContentEffects(content)
  try {
    const parsed = JSON.parse(value) as {
      v?: number
      taskId?: unknown
      parentTaskId?: unknown
      worktrees?: unknown
      directories?: unknown
    }
    if (
      (parsed.v !== 1 && parsed.v !== 2) ||
      typeof parsed.taskId !== 'string' ||
      !Array.isArray(parsed.worktrees) ||
      !parsed.worktrees.every(
        (target) =>
          target !== null &&
          typeof target === 'object' &&
          typeof (target as DeleteWorktreeTarget).repoPath === 'string' &&
          typeof (target as DeleteWorktreeTarget).worktreePath === 'string',
      ) ||
      // `directories` 只有 v2 带、也只有 v2 读；v1（PG 侧 `{ v, taskId, taskIds, worktrees }`）从来
      // 没有它，改从 members 推导。这条曾是无条件校验，于是每个 v1 计划都在此判 null、下面的
      // v1 分支成了死代码——PG 删除崩溃恢复永久卡在 recovery-required。见
      // `tests/rfc359-w5-delete-cleanup-plan-v1.test.ts`。
      (parsed.v === 2 &&
        (!Array.isArray(parsed.directories) ||
          !parsed.directories.every((dir) => typeof dir === 'string')))
    ) {
      return null
    }
    const directories =
      parsed.v === 2
        ? (parsed.directories as string[])
        : members.flatMap((member) => content.directories(member.taskId))
    return {
      v: 2,
      taskId: parsed.taskId,
      parentTaskId: typeof parsed.parentTaskId === 'string' ? parsed.parentTaskId : null,
      // RFC-726: the stored plan's references are decoded here (the plan only ever holds bound ones).
      worktrees: parsed.worktrees as DeleteWorktreeTarget[],
      directories,
    }
  } catch {
    return null
  }
}

/** Best-effort disk cleanup after the row is gone: worktrees + snapshot refs + scratch dirs. */
export async function cleanupDeletedTaskResources(
  plan: DeleteCleanupPlanV2,
  effects: TaskDeletionEffects,
): Promise<'done' | 'pending'> {
  requireTaskDeletionEffects(effects)
  let cleanup: 'done' | 'pending' = 'done'
  const fail = (what: string, err: unknown): void => {
    cleanup = 'pending'
    log.warn('task delete cleanup step failed', {
      taskId: plan.taskId,
      what,
      error: err instanceof Error ? err.message : String(err),
    })
  }
  for (const wt of plan.worktrees) {
    try {
      await effects.repositories.removeWorktree({
        repoPath: wt.repoPath,
        worktreePath: wt.worktreePath,
        force: true,
      })
    } catch (err) {
      fail('removeWorktree', err)
      try {
        await effects.content.removeIfPresent(wt.worktreePath)
      } catch (fallbackError) {
        fail('rmSync-worktree', fallbackError)
      }
    }
    try {
      await effects.repositories.deleteSnapshotRefs(wt.repoPath, plan.taskId)
    } catch (err) {
      fail('deleteSnapshotRefs', err)
    }
  }
  for (const dir of plan.directories) {
    try {
      await effects.content.removeIfPresent(dir)
    } catch (err) {
      fail('rmSync-dir', err)
    }
  }
  return cleanup
}

interface DeletedAudience {
  readonly taskId: string
  readonly visibleUserIds: ReadonlySet<string>
}

/** RFC-633 §7.2: the tasks from `parentTaskId` up, nearest first (bounded like the recompute walk). */
async function ancestorChain(tx: PersistenceTx, parentTaskId: string | null): Promise<string[]> {
  const { tasks } = tablesOf(tx)
  const chain: string[] = []
  let cursor = parentTaskId
  for (let depth = 0; cursor !== null && depth < 64; depth += 1) {
    if (chain.includes(cursor)) break
    const parent: { readonly id: string; readonly parentTaskId: string | null } | undefined = (
      await tx
        .select({ id: tasks.id, parentTaskId: tasks.parentTaskId })
        .from(tasks)
        .where(eq(tasks.id, cursor))
        .limit(1)
    )[0]
    if (parent === undefined) break
    chain.push(parent.id)
    cursor = parent.parentTaskId
  }
  return chain
}

/**
 * The DB half of a resumed delete: re-check terminal status, prove the claimed member set is still
 * exactly the cascade tree, drop the root row (FK cascade takes the tree), bubble
 * `branch_started_at` up the ancestor chain and advance the claim to db-finalized — one transaction.
 */
async function finalizeDeleteRowsTx(input: {
  readonly db: PersistenceDb
  readonly claim: TerminalMaintenanceClaim
  readonly rootTaskId: string
  readonly members: readonly MaintenanceMemberSnapshot[]
  readonly plan: DeleteCleanupPlanV2
  /** RFC-654: the deletion's collaboration half (RFC-476's participant), bound to this transaction. */
  readonly collaboration: TaskDeletionCollaborationInTx
  /** RFC-633 §7.2: the run statistics projection's half of the deletion. */
  readonly observation: TaskDeletionObservationPort
}): Promise<{ claim: TerminalMaintenanceClaim; audiences: readonly DeletedAudience[] }> {
  return await databaseSessionFor(input.db).transaction(async (tx) => {
    const { taskExecutionMaintenanceClaims } = tablesOf(tx)
    const { tasks } = tablesOf(tx)
    const collaboration = input.collaboration(tx)
    await engineOf(tx).lockAggregateRoot(
      tx,
      taskExecutionMaintenanceClaims,
      taskExecutionMaintenanceClaims.id,
      input.claim.claimId,
    )
    await assertTerminalMaintenanceClaimTx(tx, {
      claim: input.claim,
      expectedState: 'io-complete',
    })
    const fresh = (
      await tx
        .select({
          status: tasks.status,
          parentTaskId: tasks.parentTaskId,
          ownerUserId: tasks.ownerUserId,
        })
        .from(tasks)
        .where(eq(tasks.id, input.rootTaskId))
        .limit(1)
    )[0]
    let audiences: DeletedAudience[] = []
    if (fresh !== undefined) {
      if (!isTerminalTaskStatus(fresh.status as TaskStatus)) {
        throw new ConflictError(
          'task-terminal-maintenance-conflict',
          `task '${input.rootTaskId}' changed during delete recovery`,
        )
      }
      // 级联树：parent_task_id 的 BFS（与 snapshotTree 同形），不依赖任一方言的递归 CTE。
      const cascadeRows: Array<{ id: string; ownerUserId: string | null }> = [
        { id: input.rootTaskId, ownerUserId: fresh.ownerUserId },
      ]
      const seen = new Set([input.rootTaskId])
      let frontier = [input.rootTaskId]
      while (frontier.length > 0) {
        const children = await tx
          .select({ id: tasks.id, ownerUserId: tasks.ownerUserId })
          .from(tasks)
          .where(inArray(tasks.parentTaskId, frontier))
          .orderBy(asc(tasks.id))
        const next: string[] = []
        for (const child of children) {
          if (seen.has(child.id)) continue
          seen.add(child.id)
          cascadeRows.push(child)
          next.push(child.id)
        }
        frontier = next
      }
      const cascadeIds = cascadeRows.map((row) => row.id)
      const claimedIds = input.members.map((member) => member.taskId).sort()
      if (JSON.stringify([...cascadeIds].sort()) !== JSON.stringify(claimedIds)) {
        throw new ConflictError(
          'task-terminal-maintenance-conflict',
          `task tree '${input.rootTaskId}' changed during delete recovery`,
        )
      }
      const collaborators = await collaboration.members(cascadeIds)
      audiences = cascadeRows.map((row) => {
        const visibleUserIds = new Set<string>()
        if (row.ownerUserId !== null) visibleUserIds.add(row.ownerUserId)
        for (const collaborator of collaborators) {
          if (collaborator.taskId === row.id) visibleUserIds.add(collaborator.userId)
        }
        return { taskId: row.id, visibleUserIds }
      })
      await collaboration.deleteFeedback(cascadeIds)
      // RFC-633 §7.2: the resumed deletion takes the subtree's statistics with it, in the same
      // transaction and before the task rows go (as `deleteTask` does), and marks the tasks above.
      await input.observation.deletedInTx(tx, {
        taskIds: cascadeIds,
        ancestorTaskIds: await ancestorChain(tx, fresh.parentTaskId ?? input.plan.parentTaskId),
      })
      await tx.delete(tasks).where(eq(tasks.id, input.rootTaskId))

      let cursor = fresh.parentTaskId ?? input.plan.parentTaskId
      for (let depth = 0; cursor !== null && depth < 64; depth += 1) {
        const parent = (
          await tx
            .select({ id: tasks.id, parentTaskId: tasks.parentTaskId, startedAt: tasks.startedAt })
            .from(tasks)
            .where(eq(tasks.id, cursor))
            .limit(1)
        )[0]
        if (parent === undefined) break
        const childMax = (
          await tx
            .select({ v: sql<number>`coalesce(max(${tasks.branchStartedAt}), 0)`.mapWith(Number) })
            .from(tasks)
            .where(eq(tasks.parentTaskId, parent.id))
        )[0]
        await tx
          .update(tasks)
          .set({ branchStartedAt: Math.max(parent.startedAt ?? 0, childMax?.v ?? 0) })
          .where(eq(tasks.id, parent.id))
        cursor = parent.parentTaskId
      }
    }
    const claim = await transitionTerminalMaintenanceClaimTx(tx, {
      claim: input.claim,
      to: 'db-finalized',
      now: Date.now(),
    })
    return { claim, audiences }
  })
}

export interface TaskDeleteRecoveryInput {
  readonly db: PersistenceDb
  readonly executionPermits: TaskExecutionPermitRegistry
  /** RFC-526: the deployment's deletion effects (the daemon gives its selection's). */
  readonly effects: TaskDeletionEffects
  /** RFC-654: the deletion's collaboration half (audience snapshot, feedback rows), as the user delete takes it. */
  readonly collaboration: TaskDeletionCollaborationInTx
  /** RFC-671: the application's tasks-list topic; a resumed deletion announces its tasks there, like a fresh one. */
  readonly tasksList: TasksListRealtimeTopic
  /** RFC-633 §7.2: the run statistics projection's half of a resumed deletion. */
  readonly observation: TaskDeletionObservationPort
  /** RFC-739: where the start says what it resumed. */
  readonly log: Pick<Logger, 'info'>
}

/** Resume exact RFC-328 delete claims left by a daemon/process crash. */
export async function recoverInterruptedTaskDeletes(
  input: TaskDeleteRecoveryInput,
): Promise<DeleteRecoveryResult> {
  const { db, executionPermits, effects, collaboration, tasksList, observation } = input
  requireTaskDeletionEffects(effects)
  const terminalMaintenance = new DrizzleTerminalMaintenancePersistence(db)
  const completed: string[] = []
  const cleanupPending: string[] = []
  const recoveryRequired: string[] = []
  for (const item of await terminalMaintenance.listRecoverable({ operation: 'delete' })) {
    const plan = parseDeleteCleanupPlan(item.cleanupPlanJson, item.members, effects.content)
    let claim: TerminalMaintenanceClaim = item.claim
    let state = item.state
    if (plan === null) {
      if (state !== 'recovery-required') {
        await terminalMaintenance.transition({ claim, to: 'recovery-required' })
      }
      recoveryRequired.push(item.rootTaskId)
      continue
    }

    const { tasks } = tablesOf(db)
    const rootBefore = (
      await db.select({ id: tasks.id }).from(tasks).where(eq(tasks.id, item.rootTaskId)).limit(1)
    )[0]
    if (state === 'recovery-required') {
      const to = rootBefore === undefined ? 'db-finalized' : 'io-complete'
      claim = await terminalMaintenance.transition({ claim, to })
      state = to
    } else if (state === 'claimed') {
      claim = await terminalMaintenance.transition({ claim, to: 'io-complete' })
      state = 'io-complete'
    }

    let audiences: readonly DeletedAudience[] = []
    if (state === 'io-complete') {
      const release = await executionPermits.getTaskWriteSem(item.rootTaskId).acquire()
      try {
        const finalized = await finalizeDeleteRowsTx({
          db,
          claim,
          rootTaskId: item.rootTaskId,
          members: item.members,
          plan,
          collaboration,
          observation,
        })
        claim = finalized.claim
        audiences = finalized.audiences
      } finally {
        release()
      }
      state = 'db-finalized'
      // RFC-633 §7.2: the resumed deletion committed — the statistics pages hear about it.
      if (audiences.length > 0)
        observation.afterDeletedCommit(audiences.map((audience) => audience.taskId))
      for (const audience of audiences) {
        tasksList.publish(
          { type: 'task.deleted', taskId: audience.taskId },
          {
            kind: 'task.deleted-audience',
            taskId: audience.taskId,
            visibleUserIds: audience.visibleUserIds,
          },
        )
      }
    }

    if (state === 'db-finalized' || state === 'cleanup-pending') {
      const cleanup = await cleanupDeletedTaskResources(plan, effects)
      if (cleanup === 'done') {
        await terminalMaintenance.complete({ claim })
        completed.push(item.rootTaskId)
      } else {
        if (state === 'db-finalized') {
          await terminalMaintenance.transition({ claim, to: 'cleanup-pending' })
        }
        cleanupPending.push(item.rootTaskId)
      }
    }
  }
  const result = { completed, cleanupPending, recoveryRequired }
  if (completed.length > 0 || cleanupPending.length > 0 || recoveryRequired.length > 0)
    input.log.info('terminal task delete recovery', { ...result })
  return result
}
