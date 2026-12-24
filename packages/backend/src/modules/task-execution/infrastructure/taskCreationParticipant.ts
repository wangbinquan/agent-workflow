import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { tablesOf, type PersistenceTables } from '@/platform/persistence/sessionTables'
import { insertOne } from '@/platform/persistence/singleInsert'
import { and, desc, eq } from 'drizzle-orm'
import type { TaskCreationParticipantInTx } from '../application/ports/taskCreation'
import { TASK_EXECUTION_GENERATION_CAUSES } from '../domain/taskExecutionGeneration'
import type { TaskExecutionGenerationsParticipantInTx } from '../application/ports/taskExecutionGenerations'

import { splitTaskCreation } from '../domain/taskCreation'
import type { TaskCreationSplit } from '../domain/taskCreationRows'
import { writeTaskWorkspaceDirectoriesInTx } from './taskWorkspaceDirectoryParticipant'

/** Caller owns the transaction; root, child and fusion share this one task writer. */
export function createTaskCreationParticipantInTx(tx: PersistenceDb): TaskCreationParticipantInTx {
  return {
    async create(input) {
      const tables = tablesOf(tx)
      const split = splitTaskCreation(input)
      await insertOne(tx, tables.tasks, split.task)
      await insertOne(tx, tables.taskDefinitions, split.definition)
      await insertOne(tx, tables.taskLaunchContexts, split.launchContext)
      await insertOne(tx, tables.taskWorkspaces, split.workspace)
      await insertOne(tx, tables.taskExecutionGenerations, split.generation)
      if (split.mounts.length)
        await tx.insert(tables.taskRepositoryMounts).values([...split.mounts])
      if (split.workgroupState) await insertOne(tx, tables.workgroupTaskState, split.workgroupState)
      await writeTaskWorkspaceDirectoriesInTx(
        tx,
        input.core.id,
        split.mounts.map((repo) => repo.mountPath ?? ''),
        input.nodePaths,
      )
      return split.lineage
    },
  }
}

export const taskExecutionGenerationsParticipant: TaskExecutionGenerationsParticipantInTx = {
  async openGeneration(tx, input) {
    const { taskExecutionGenerations: generations } = tablesOf(tx)
    if (!input.operationRef || !TASK_EXECUTION_GENERATION_CAUSES.includes(input.cause))
      throw new Error('task-generation-operation-invalid')
    const existing = (
      await tx
        .select()
        .from(generations)
        .where(
          and(
            eq(generations.taskId, input.taskId),
            eq(generations.operationRef, input.operationRef),
          ),
        )
    )[0]
    if (existing) {
      if (
        existing.cause !== input.cause ||
        existing.previousGenerationSeq !== input.previousGenerationSeq
      )
        throw new Error('task-generation-operation-conflict')
      return { ...existing, cause: input.cause }
    }
    const latest = (
      await tx
        .select()
        .from(generations)
        .where(eq(generations.taskId, input.taskId))
        .orderBy(desc(generations.generationSeq))
        .limit(1)
    )[0]
    if (!latest || latest.generationSeq !== input.previousGenerationSeq)
      throw new Error('task-generation-stale-predecessor')
    const row = { ...input, generationSeq: latest.generationSeq + 1 }
    await insertOne(tx, generations, row)
    return row
  },
}

/**
 * RFC-681: the creation rows are structural domain types (`domain/taskCreationRows.ts`). Each one must still name only
 * columns of its table and be assignable to its insert type — the excess-key protection the explicit
 * `PersistenceTables[...]['$inferInsert']` annotations of the retired `application/ports/taskSplit.ts` gave. A row
 * with a key its table lacks, or a value its column refuses, turns its slot into `never` and the `true` below into a
 * compile error (the idiom of `application/lifecycleAlerts/lifecycleInvariants.ts`).
 */
type _InsertRow<Row, Table extends keyof PersistenceTables> =
  Exclude<keyof Row, keyof PersistenceTables[Table]['$inferInsert']> extends never
    ? Row extends PersistenceTables[Table]['$inferInsert']
      ? true
      : never
    : never
const _CREATION_ROWS_ARE_INSERTS: [
  _InsertRow<TaskCreationSplit['task'], 'tasks'>,
  _InsertRow<TaskCreationSplit['definition'], 'taskDefinitions'>,
  _InsertRow<TaskCreationSplit['launchContext'], 'taskLaunchContexts'>,
  _InsertRow<TaskCreationSplit['workspace'], 'taskWorkspaces'>,
  _InsertRow<TaskCreationSplit['mounts'][number], 'taskRepositoryMounts'>,
  _InsertRow<TaskCreationSplit['generation'], 'taskExecutionGenerations'>,
  _InsertRow<NonNullable<TaskCreationSplit['workgroupState']>, 'workgroupTaskState'>,
] = [true, true, true, true, true, true, true]
