import { and, eq } from 'drizzle-orm'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { tablesOf } from '@/platform/persistence/sessionTables'
import type { RoomWakePersistence, RoomWakeRef } from '../application/ports/roomWake'
import { isLegacyTaskGateContinuationPayload } from '../domain/humanGateContinuation'
import type { DrizzleTaskRuntimeLifecyclePersistence } from './taskRuntimeLifecyclePersistence'

const failure = 'room-wake-exhausted'

// A stale intent aborts the local transaction, including when its task is
// pending again for a successor. It is not an error for the room caller.
class RoomIntentNoLongerPending extends Error {}

// Match the exact admission written by workgroupTaskRoomTaskParticipant.
function pendingIntent(db: PersistenceDb, ref: RoomWakeRef) {
  const { taskExecutionIntents: intents } = tablesOf(db)
  return and(
    eq(intents.id, ref.intentId),
    eq(intents.taskId, ref.taskId),
    eq(intents.kind, 'gate-continuation'),
    eq(intents.source, 'rest'),
    eq(intents.state, 'pending'),
  )
}

async function pendingPayload(db: PersistenceDb, ref: RoomWakeRef) {
  const { tasks, taskExecutionIntents: intents } = tablesOf(db)
  const [row] = await db
    .select({ payload: intents.payloadJson })
    .from(intents)
    .innerJoin(tasks, eq(tasks.id, intents.taskId))
    .where(and(pendingIntent(db, ref), eq(tasks.status, 'pending')))
    .limit(1)
  return row && isLegacyTaskGateContinuationPayload(row.payload) ? row.payload : null
}

export function createRoomWakePersistence(
  db: PersistenceDb,
  lifecycle: Pick<DrizzleTaskRuntimeLifecyclePersistence, 'trySetWithGuard'>,
): RoomWakePersistence {
  return {
    async isPending(ref) {
      return (await pendingPayload(db, ref)) !== null
    },
    async interruptPending(ref) {
      const now = Date.now()
      try {
        return await lifecycle.trySetWithGuard(
          {
            taskId: ref.taskId,
            to: 'interrupted',
            allowedFrom: ['pending'],
            extra: {
              finishedAt: now,
              errorSummary: failure,
              errorMessage: 'The room change was saved but execution did not start.',
            },
            now,
            reason: failure,
          },
          async (tx) => {
            const { taskExecutionIntents: intents } = tablesOf(tx)
            const payload = await pendingPayload(tx, ref)
            if (payload !== null) {
              // A late claim can win after the read. Losing this update must
              // also roll back the task transition. Never settle a successor.
              const changed = await tx
                .update(intents)
                .set({ state: 'failed', failureCode: failure, completedAt: now, updatedAt: now })
                .where(and(pendingIntent(tx, ref), eq(intents.payloadJson, payload)))
                .returning({ id: intents.id })
              if (changed.length === 1) return
            }
            throw new RoomIntentNoLongerPending()
          },
        )
      } catch (error) {
        if (error instanceof RoomIntentNoLongerPending) return false
        throw error
      }
    },
  }
}
