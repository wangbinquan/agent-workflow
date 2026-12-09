// RFC-676 (RFC-294 S17 exit gate) — the membership facts task-execution's read models compose, built by the owner of the
// member rows. Moved verbatim from task-execution's `taskAuthorization.ts` at f71495a1 (`taskCollaboratorTaskIds` and the
// member rows of `readTaskAudiences`). Task-execution keeps the visibility rule (`owner = me OR id IN (…)`, the
// `tasks:read:all` pass) and declares the types (`TaskMembershipSubquery`, `TaskMembershipRowsRead`); bootstrap hands these
// functions to its read model factories, so neither side names the other's tables. Only drizzle and the session tables
// here (no collaboration imports), so pure test pools can build the read models with them.
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { chunkedAll } from '@/platform/persistence/sqlChunk'
import { eq, inArray, type Placeholder } from 'drizzle-orm'

/** A read handle: the database, a transaction or a narrower read-only view (only `select` is used). */
type TaskMembershipReader = Pick<PersistenceDb, 'select'>

/**
 * 「该用户是成员（任意角色）的任务 id」—— the same-statement subquery the visibility rule and the list's ownership scope
 * compose as `id IN (…)`. `userId` may be a Placeholder: the overview counts compile it into prepared templates.
 */
export function taskMembershipSubquery(db: TaskMembershipReader, userId: string | Placeholder) {
  const { taskCollaborators } = tablesOf(db)
  return db
    .select({ taskId: taskCollaborators.taskId })
    .from(taskCollaborators)
    .where(eq(taskCollaborators.userId, userId))
}

/** The membership rows (any role) of the tasks, read in SQL-safe chunks — the visibility rule's audiences. */
export async function readTaskMemberships(db: TaskMembershipReader, taskIds: readonly string[]) {
  return await chunkedAll(taskIds, (chunk) => {
    const { taskCollaborators } = tablesOf(db)
    return db
      .select({
        taskId: taskCollaborators.taskId,
        userId: taskCollaborators.userId,
        role: taskCollaborators.role,
      })
      .from(taskCollaborators)
      .where(inArray(taskCollaborators.taskId, chunk))
  })
}
