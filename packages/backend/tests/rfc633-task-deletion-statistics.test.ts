// RFC-633 §7.2 (design/RFC-633-observability-complete-live-statistics/design.md) — a task deletion
// takes the deleted subtree's statistics with it, inside the deletion transaction.
//
// Why this test exists: `tasks:delete` is a hard delete, and the statistics projection keeps its
// own rows per unit. If the projection learned of a deletion only afterwards, a projection write
// racing it could bring a deleted unit back; and the tasks above the subtree (whose numbers
// include the deleted descendants) would keep stale statistics. So task-execution calls its own
// structural port `TaskDeletionObservationPort` (bootstrap binds run observation's deletion
// participant): `deletedInTx` inside the deletion transaction, with the whole deleted subtree and
// the parent chain nearest first, and `afterDeletedCommit` once it committed. A failing projection
// half fails the deletion; a deletion without the port is exactly the old one.
import { expect, test } from 'bun:test'
import { inArray } from 'drizzle-orm'

import { deleteTask } from '@/modules/task-execution/infrastructure/taskDelete'
import type { TaskDeletionObservationPort } from '@/modules/task-execution/composition/taskArchiveMaintenance'
import { createTaskDeletionCollaborationParticipantInTx } from '@/modules/collaboration/infrastructure/taskDeletionParticipant'
import { databaseTransactionIsActive } from '@/platform/persistence/databaseTransaction'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { describeEachProvider } from './helpers/eachProvider'
import { testExecutionPermits } from './helpers/executionPermits'
import { readTaskFixtures, taskFixture, workflowFixture } from './helpers/model'
import { composeStandaloneTaskDeletionEffects } from './helpers/standaloneTaskDeletionEffects'
import { testTasksListRealtimeTopic } from './helpers/realtimeTopics'

const NOW = 1_788_969_612_066
const EMPTY_DEF = JSON.stringify({ $schema_version: 4, inputs: [], nodes: [], edges: [] })

async function seedTree(
  db: PersistenceDb,
): Promise<Record<'root' | 'parent' | 'child' | 'leaf', string>> {
  await workflowFixture(db, {
    id: 'wf_rfc633_delete',
    name: 'rfc633-delete',
    definition: EMPTY_DEF,
  })
  const ids = {
    root: 'task_rfc633_root',
    parent: 'task_rfc633_parent',
    child: 'task_rfc633_child',
    leaf: 'task_rfc633_leaf',
  }
  const seed = async (id: string, parentTaskId: string | null) =>
    await taskFixture(db, {
      id,
      name: id,
      workflowId: 'wf_rfc633_delete',
      workflowSnapshot: EMPTY_DEF,
      repoPath: '',
      worktreePath: '',
      baseBranch: 'main',
      branch: `agent-workflow/${id}`,
      status: 'done',
      inputs: '{}',
      startedAt: NOW,
      finishedAt: NOW + 1_000,
      ...(parentTaskId === null ? {} : { parentTaskId, invocationDepth: 1 }),
    })
  await seed(ids.root, null)
  await seed(ids.parent, ids.root)
  await seed(ids.child, ids.parent)
  await seed(ids.leaf, ids.child)
  return ids
}

const deletion = (observation?: TaskDeletionObservationPort) => ({
  effects: composeStandaloneTaskDeletionEffects(),
  executionPermits: testExecutionPermits,
  collaboration: createTaskDeletionCollaborationParticipantInTx,
  activity: { isActive: () => false, awaitReleasedSettled: async () => {} },
  // RFC-671: the deletion announces on a tasks-list topic (nothing reads it here).
  tasksList: testTasksListRealtimeTopic(),
  ...(observation === undefined ? {} : { observation }),
})

describeEachProvider('RFC-633 task deletion statistics port', (harness) => {
  test('the projection half runs in the deletion transaction with the subtree and the parent chain, then hears the commit', async () => {
    const ids = await seedTree(harness.db)
    const calls: string[] = []
    const seen: {
      inside?: { taskIds: string[]; ancestorTaskIds: string[]; open: boolean; rows: number }
      committed?: string[]
    } = {}
    const observation: TaskDeletionObservationPort = {
      async deletedInTx(tx, input) {
        calls.push('deletedInTx')
        const { tasks } = tablesOf(tx)
        const rows = await tx
          .select({ id: tasks.id })
          .from(tasks)
          .where(inArray(tasks.id, [...input.taskIds]))
        seen.inside = {
          taskIds: [...input.taskIds].sort(),
          ancestorTaskIds: [...input.ancestorTaskIds],
          open: databaseTransactionIsActive(tx),
          rows: rows.length,
        }
      },
      afterDeletedCommit(taskIds) {
        calls.push('afterDeletedCommit')
        seen.committed = [...taskIds].sort()
      },
    }
    await deleteTask(harness.db, ids.child, deletion(observation))
    expect(calls).toEqual(['deletedInTx', 'afterDeletedCommit'])
    // Inside the deletion transaction, before the rows went: the whole subtree, the parent chain
    // nearest first.
    expect(seen.inside).toEqual({
      taskIds: [ids.child, ids.leaf].sort(),
      ancestorTaskIds: [ids.parent, ids.root],
      open: true,
      rows: 2,
    })
    expect(seen.committed).toEqual([ids.child, ids.leaf].sort())
    expect(await readTaskFixtures(harness.db, { id: ids.child })).toEqual([])
    expect(await readTaskFixtures(harness.db, { id: ids.parent })).toHaveLength(1)
  })

  test('a root deletion has no parent chain', async () => {
    const ids = await seedTree(harness.db)
    const seen: { ancestors?: readonly string[] } = {}
    await deleteTask(
      harness.db,
      ids.root,
      deletion({
        async deletedInTx(_tx, input) {
          seen.ancestors = input.ancestorTaskIds
        },
        afterDeletedCommit() {},
      }),
    )
    expect(seen.ancestors).toEqual([])
    expect(await readTaskFixtures(harness.db, { id: ids.leaf })).toEqual([])
  })

  test('a failing projection half fails the deletion: nothing is deleted, nothing is announced', async () => {
    const ids = await seedTree(harness.db)
    const seen = { announced: false }
    await expect(
      deleteTask(
        harness.db,
        ids.child,
        deletion({
          async deletedInTx() {
            throw new Error('projection tombstone failed')
          },
          afterDeletedCommit() {
            seen.announced = true
          },
        }),
      ),
    ).rejects.toThrow('projection tombstone failed')
    expect(seen.announced).toBe(false)
    expect(await readTaskFixtures(harness.db, { id: ids.child })).toHaveLength(1)
    expect(await readTaskFixtures(harness.db, { id: ids.leaf })).toHaveLength(1)
  })

  test('without the port a deletion is exactly the old one', async () => {
    const ids = await seedTree(harness.db)
    const result = await deleteTask(harness.db, ids.child, deletion())
    expect(result.taskId).toBe(ids.child)
    expect(await readTaskFixtures(harness.db, { id: ids.leaf })).toEqual([])
  })
})
