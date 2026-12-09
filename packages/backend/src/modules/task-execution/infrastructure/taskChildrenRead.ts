import { and, desc, eq, sql } from 'drizzle-orm'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { tablesOf } from '@/platform/persistence/sessionTables'
import type { TaskChildrenRead } from '../application/ports/taskChildren'
import { taskVisibilityCondition, type TaskMembershipSubquery } from './taskAuthorization'

export function createTaskChildrenRead(
  db: PersistenceDb,
  /** RFC-676: collaboration's member task ids subquery (bootstrap hands it over). */
  memberTaskIds: TaskMembershipSubquery,
): TaskChildrenRead {
  return {
    async page({ parentTaskId, viewer, take, after }) {
      const { tasks } = tablesOf(db)
      return await db
        .select({ id: tasks.id, status: tasks.status, startedAt: tasks.startedAt })
        .from(tasks)
        .where(
          and(
            eq(tasks.parentTaskId, parentTaskId),
            eq(tasks.catalogVisibility, 'public'),
            taskVisibilityCondition(db, memberTaskIds, viewer),
            after === null
              ? undefined
              : sql`(${tasks.startedAt}, ${tasks.id}) < (${after.startedAt}, ${after.id})`,
          ),
        )
        .orderBy(desc(tasks.startedAt), desc(tasks.id))
        .limit(take)
    },
  }
}
