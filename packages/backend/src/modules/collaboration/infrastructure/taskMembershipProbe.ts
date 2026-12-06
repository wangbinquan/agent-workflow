// RFC-657: of the tasks, those a user has a membership row on (any role; one id per row). Moved verbatim from
// integration's webhook delivery detail (`webhookDeliveryQueries.ts` at 624ed4885). Kept in its own file with no
// collaboration imports so pure test pools can build it without the context's mutable singletons.
import { and, eq, inArray } from 'drizzle-orm'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { tablesOf } from '@/platform/persistence/sessionTables'

export function createTaskMembershipProbe(db: PersistenceDb) {
  return Object.freeze({
    async memberTaskIds(userId: string, taskIds: readonly string[]): Promise<readonly string[]> {
      if (taskIds.length === 0) return []
      const { taskCollaborators } = tablesOf(db)
      return (
        await db
          .select({ taskId: taskCollaborators.taskId })
          .from(taskCollaborators)
          .where(
            and(
              inArray(taskCollaborators.taskId, [...taskIds]),
              eq(taskCollaborators.userId, userId),
            ),
          )
      ).map((row) => row.taskId)
    },
  })
}
