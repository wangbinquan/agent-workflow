import { tablesOf } from '@/platform/persistence/sessionTables'
import { asc, eq } from 'drizzle-orm'
import type { TaskMountKeysReaderInTx } from '../application/ports/taskMountKeys'

/** A task's real mounts in ordinal order: the placeholder a mountless task shows never becomes a checkpoint. */
export const taskMountKeysReader: TaskMountKeysReaderInTx = {
  async list(tx, taskId) {
    const { taskRepositoryMounts } = tablesOf(tx)
    return await tx
      .select({
        repoKey: taskRepositoryMounts.repoKey,
        ordinal: taskRepositoryMounts.ordinal,
        mountPath: taskRepositoryMounts.mountPath,
      })
      .from(taskRepositoryMounts)
      .where(eq(taskRepositoryMounts.taskId, taskId))
      .orderBy(asc(taskRepositoryMounts.ordinal))
  },
}
