import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { eq } from 'drizzle-orm'
import type { TaskPreparationQueries } from '../application/ports/taskPreparation'
import { decodeRequestedSourceJson, requestedSourceView } from '../domain/requestedSourceCodec'
import { taskReadColumns, taskRequestedSourceColumns } from './taskRepositorySql'

export function createTaskPreparationQueries(db: PersistenceDb): TaskPreparationQueries {
  return {
    async context(taskId) {
      const { tasks } = tablesOf(db)
      const row = (
        await db
          .select({
            id: tasks.id,
            status: tasks.status,
            workflowId: taskReadColumns(db).workflowId,
            subjectKind: taskReadColumns(db).subjectKind,
            sourceId: taskReadColumns(db).sourceId,
            sourceName: taskReadColumns(db).sourceName,
            name: tasks.name,
            ...taskRequestedSourceColumns(db),
            workingBranch: taskReadColumns(db).workingBranch,
            gitUserName: taskReadColumns(db).gitUserName,
            gitUserEmail: taskReadColumns(db).gitUserEmail,
            worktreePath: taskReadColumns(db).worktreePath,
            workspacePruningAt: tasks.workspacePruningAt,
            workspacePrunedAt: tasks.workspacePrunedAt,
          })
          .from(tasks)
          .where(eq(tasks.id, taskId))
          .limit(1)
      )[0]

      if (row === undefined) return undefined
      return {
        id: row.id,
        status: row.status,
        workflowId: row.workflowId,
        name: row.name,
        spaceKind: row.spaceKind,
        workingBranch: row.workingBranch,
        gitUserName: row.gitUserName,
        gitUserEmail: row.gitUserEmail,
        worktreePath: row.worktreePath,
        workspacePruningAt: row.workspacePruningAt,
        workspacePrunedAt: row.workspacePrunedAt,
        requestedSource: requestedSourceView(decodeRequestedSourceJson(row.requestedSource)),
      }
    },
    async status(taskId) {
      const { tasks } = tablesOf(db)
      return (await db.select({ status: tasks.status }).from(tasks).where(eq(tasks.id, taskId)))[0]
    },
  }
}
