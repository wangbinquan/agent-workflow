// RFC-359 W4-B1 批 2g —— 待处理 intent 的读取：一份实现，两个 provider 共用。准入在 `taskContinuationAdmission.ts`。

import { tablesOf } from '@/platform/persistence/sessionTables'
import { and, asc, eq } from 'drizzle-orm'

import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import type { TaskExecutionIntentPersistence } from '../application/ports/taskExecutionIntentPersistence'
import { isLegacyTaskGateContinuationPayload } from '../domain/humanGateContinuation'

export class DrizzleTaskExecutionIntentPersistence implements TaskExecutionIntentPersistence {
  constructor(private readonly db: PersistenceDb) {}

  async hasPendingGateSuccessor(taskId: string): Promise<boolean> {
    const { taskExecutionIntents } = tablesOf(this.db)
    const rows = await this.db
      .select({ id: taskExecutionIntents.id })
      .from(taskExecutionIntents)
      .where(
        and(
          eq(taskExecutionIntents.taskId, taskId),
          eq(taskExecutionIntents.kind, 'gate-continuation'),
          eq(taskExecutionIntents.state, 'pending'),
        ),
      )
      .limit(1)
    return rows.length > 0
  }

  // RFC-654: moved verbatim from collaboration's continuation recovery query (it read this table directly).
  async listPendingGateContinuations(): Promise<
    readonly Readonly<{ taskId: string; continuationRef: string }>[]
  > {
    const { taskExecutionIntents } = tablesOf(this.db)
    const rows = await this.db
      .select({
        taskId: taskExecutionIntents.taskId,
        continuationRef: taskExecutionIntents.id,
        payloadJson: taskExecutionIntents.payloadJson,
      })
      .from(taskExecutionIntents)
      .where(
        and(
          eq(taskExecutionIntents.kind, 'gate-continuation'),
          eq(taskExecutionIntents.state, 'pending'),
        ),
      )
      .orderBy(asc(taskExecutionIntents.createdAt), asc(taskExecutionIntents.id))

    return rows
      .filter((row) => !isLegacyTaskGateContinuationPayload(row.payloadJson))
      .map(({ taskId, continuationRef }) => ({ taskId, continuationRef }))
  }
}
