// RFC-674 (RFC-294 S15 batch 1) — the task membership persistence the membership use cases take
// (`application/taskMembership.ts`), moved verbatim from `infrastructure/taskCollab.ts` (RFC-036 / RFC-349 / RFC-099):
// the membership reads, the task row read through task-execution's gate queries, and the member replacement's
// transaction (statements and order unchanged). The accounts are no longer read here: the use cases take
// identity-access's reads (RFC-659's port).
import type { TaskExecutionParticipantBindings } from './taskExecutionParticipantBindings'
import { tablesOf, type PersistenceTables } from '@/platform/persistence/sessionTables'
import type { AssignableTaskMemberRole } from '@agent-workflow/shared'
import { and, eq } from 'drizzle-orm'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { databaseSessionFor } from '@/platform/persistence/databaseTransaction'
import type { TaskMembershipStore } from '../application/ports/taskMembershipStore'
import { planMembersReplacement } from '../domain/membersReplacement'
import { collaborationFactsChangedAfterCommit } from './collaborationFactChanges'

/**
 * Any membership row at all — including RFC-324's `observer`. This is the
 * VISIBILITY predicate: an observer was added precisely so they could watch.
 */
export async function hasMembership(
  db: PersistenceDb,
  taskId: string,
  userId: string,
): Promise<boolean> {
  const { taskCollaborators } = tablesOf(db)
  const rows = await db
    .select()
    .from(taskCollaborators)
    .where(and(eq(taskCollaborators.taskId, taskId), eq(taskCollaborators.userId, userId)))
    .limit(1)
  return rows.length > 0
}

/**
 * RFC-324 —— 行动权成员：owner 或 collaborator，**不含 observer**。
 *
 * 这是「回答评审 / 反问」与「cancel / resume / diagnose」共用的判据。与
 * `hasMembership` 分开命名，是因为 RFC-324 之前它们是同一个问题，而现在把它们
 * 混起来正好会让观察者拿回他被明确排除的那些操作。
 */
export async function hasActingMembership(
  db: PersistenceDb,
  taskId: string,
  userId: string,
): Promise<boolean> {
  const { taskCollaborators } = tablesOf(db)
  const rows = await db
    .select({ role: taskCollaborators.role })
    .from(taskCollaborators)
    .where(and(eq(taskCollaborators.taskId, taskId), eq(taskCollaborators.userId, userId)))
  return rows.some((r) => r.role === 'owner' || r.role === 'collaborator')
}

// RFC-359 W9：RFC-326 的同步孪生 `hasActingMembershipTx(tx: DbTxSync, …)` 已删除。
// 它存在的理由是「评审决定在 `dbTxSync` 的提交点上复核成员身份」，而那条链路早在
// RFC-359 W1-T2c 就迁到了 `databaseSessionFor` 上——从那天起它在 `src` 里零调用方，
// 只剩 `tests/rfc326-tx-primitives-equivalence.test.ts` 的 AC-19 等价锁在按名字钉着它。
// 事务体里现在直接 `await hasActingMembership(tx, …)`：`tx` 与 `db` 是同一套 query builder。

export async function listCollaborators(
  db: PersistenceDb,
  taskId: string,
): Promise<PersistenceTables['taskCollaborators']['$inferSelect'][]> {
  const { taskCollaborators } = tablesOf(db)
  return db.select().from(taskCollaborators).where(eq(taskCollaborators.taskId, taskId))
}

export function createTaskMembershipStore(
  db: PersistenceDb,
  taskExecutionParticipants: TaskExecutionParticipantBindings,
): TaskMembershipStore {
  return Object.freeze<TaskMembershipStore>({
    findTask: async (taskId) =>
      (
        await taskExecutionParticipants
          .createTaskGateQueries(db)
          .listContexts([taskId])
          .then((rows) => rows.map((row) => ({ id: row.id, ownerUserId: row.ownerUserId })))
      )[0],
    hasMembership: (taskId, userId) => hasMembership(db, taskId, userId),
    hasActingMembership: (taskId, userId) => hasActingMembership(db, taskId, userId),
    listCollaborators: (taskId) => listCollaborators(db, taskId),
    async replaceMembers({ task, addedBy, body }) {
      const prevOwner = task.ownerUserId ?? null
      let nextOwner: string | null = prevOwner
      let beforeCollaborators: PersistenceTables['taskCollaborators']['$inferSelect'][] = []
      let nextMembers = new Map<string, AssignableTaskMemberRole>()

      const now = Date.now()
      // RFC-359 W9 —— 从 `dbTxSync`（bun:sqlite 独有的同步事务面）迁到中立事务原语。
      // 事务体开头锁住聚合根：这是「读一批成员 → 全量 delete → insert 回去」的形状，
      // PostgreSQL 的 SERIALIZABLE 会把 predicate lock 落在索引**页**上、连改别的任务的
      // 事务都判成读写依赖（实测 32 并发 22.9% 冲突逃逸成 500）。锁 tasks 行即可。
      await databaseSessionFor(db).transaction(async (tx) => {
        const { taskCollaborators } = tablesOf(tx)
        const taskHumanGate =
          taskExecutionParticipants.createHumanGatePersistenceParticipantInTx(tx)
        await taskHumanGate.lockTask(task.id)
        // Freeze the pre-change audience in the same transaction as the full
        // replacement. The post-commit WS frame can then authorize both sides of
        // the transition without racing a membership read.
        beforeCollaborators = await tx
          .select()
          .from(taskCollaborators)
          .where(eq(taskCollaborators.taskId, task.id))
        const plan = planMembersReplacement({
          prevOwner,
          requestedOwner: body.ownerUserId,
          requestedMembers: body.members,
          currentMembers: beforeCollaborators
            .filter((r) => r.role === 'collaborator' || r.role === 'observer')
            .map((r) => ({ userId: r.userId, role: r.role as AssignableTaskMemberRole })),
        })
        nextOwner = plan.nextOwner
        nextMembers = plan.nextMembers

        if (nextOwner !== prevOwner) {
          await taskHumanGate.transferTaskOwner(task.id, nextOwner)
        }
        await tx.delete(taskCollaborators).where(eq(taskCollaborators.taskId, task.id))
        const values: PersistenceTables['taskCollaborators']['$inferInsert'][] = []
        if (nextOwner !== null) {
          values.push({
            taskId: task.id,
            userId: nextOwner,
            role: 'owner',
            addedBy,
            addedAt: now,
          })
        }
        for (const [userId, role] of nextMembers) {
          values.push({
            taskId: task.id,
            userId,
            role,
            addedBy,
            addedAt: now,
          })
        }
        if (values.length > 0) {
          await tx.insert(taskCollaborators).values(values)
        }
        // RFC-633 §2.3: owner, collaborators and observers decide who sees the task's statistics; no
        // committed event carries them, so the replacement is announced once it commits.
        collaborationFactsChangedAfterCommit(tx, [task.id])
      })

      return { prevOwner, nextOwner, beforeCollaborators, nextMembers }
    },
  })
}
