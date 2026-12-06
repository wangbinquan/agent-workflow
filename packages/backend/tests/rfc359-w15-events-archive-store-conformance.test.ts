// RFC-359 AC1 / RFC-395 II-b O3: the Task store and its composition entry retain
// numeric rows, state watermarks and inclusive/exclusive deletion boundaries.
// The original events-archive suite separately exercises all four DB/FS faults.
// RFC-665: the watermarks are system operations' maintenance state; the store the archive receives is bootstrap's join
// of the two halves (`composeEventsArchiveStore`), and task execution's half no longer carries them.
import { nodeRunFixture, taskFixture, workflowFixture } from './helpers/model'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { expect, test } from 'bun:test'
import { eq } from 'drizzle-orm'

import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { createTaskNodeEventArchiveStore } from '@/modules/task-execution/composition'
import { createTaskNodeEventArchiveStore as ownerStore } from '@/modules/task-execution/infrastructure/taskNodeEventArchiveStore'
import { composeEventsArchiveStore } from '@/bootstrap/eventsArchiveStore'
import { describeEachProvider } from './helpers/eachProvider'

const NOW = 1_788_001_734_000

const originalConstructor = ownerStore

async function seed(db: PersistenceDb): Promise<void> {
  const { nodeRunEvents } = tablesOf(db)
  await workflowFixture(db, {
    id: 'archive-wf',
    name: 'archive-wf',
    definition: '{}',
    createdAt: NOW,
    updatedAt: NOW,
  })
  await taskFixture(db, {
    id: 'archive-task',
    name: 'archive-task',
    workflowId: 'archive-wf',
    workflowSnapshot: '{}',
    repoPath: '/tmp/archive-source',
    worktreePath: '/tmp/archive-task',
    baseBranch: 'main',
    branch: 'archive-task',
    status: 'running',
    inputs: '{}',
    startedAt: NOW,
  })
  await nodeRunFixture(
    db,
    ['archive-a', 'archive-b', 'archive-empty'].map((id) => ({
      id,
      taskId: 'archive-task',
      nodeId: id,
      status: 'running' as const,
      startedAt: NOW,
    })),
  )
  await db.insert(nodeRunEvents).values([
    { id: 7, nodeRunId: 'archive-a', ts: NOW, kind: 'text', payload: '雪🌲' },
    {
      id: 9,
      nodeRunId: 'archive-a',
      ts: NOW + 1,
      kind: 'stderr',
      payload: 'tail',
      sessionId: 'session-a',
      parentSessionId: 'parent-a',
    },
    { id: 11, nodeRunId: 'archive-b', ts: NOW + 2, kind: 'text', payload: '' },
    { id: 250_001, nodeRunId: 'archive-a', ts: NOW + 3, kind: 'text', payload: 'last' },
  ])
}

describeEachProvider('RFC-359 events archive store preserves original owner behavior', (h) => {
  test('empty tables retain nulls, numeric zeroes and durable state upsert semantics', async () => {
    const store = originalConstructor(h.db)
    expect(Object.isFrozen(store)).toBe(true)
    expect('readState' in store || 'writeState' in store).toBe(false)
    const joined = composeEventsArchiveStore(h.db)
    expect(Object.isFrozen(joined)).toBe(true)
    expect(await joined.readState('archive-fixture')).toBeNull()
    expect(await store.averageRecentPayloadBytes(10)).toBeNull()
    expect(await store.maxEventId()).toBe(0)
    expect(await store.countAllEvents()).toBe(0)
    expect(await store.oldestEvent()).toBeNull()
    expect(await store.countEventIds({ afterId: 0, throughId: 250_000 })).toBe(0)
    expect(await store.listDistinctNodeRunIds({ afterId: 0, throughId: 250_000 })).toEqual([])
    expect(await store.countEventsByNodeRunIds([])).toEqual([])
    expect(await store.countEventsForNodeRun('missing')).toBe(0)
    expect(await store.findTaskIdForNodeRun('missing')).toBeNull()
    expect(await store.listOldestEvents('missing', 2)).toEqual([])

    await joined.writeState('archive-fixture', '7', NOW)
    await joined.writeState('archive-fixture', '{"throughId":9}', NOW + 1)
    expect(await joined.readState('archive-fixture')).toBe('{"throughId":9}')
    const { maintenanceState } = tablesOf(h.db)
    expect(
      await h.db.select().from(maintenanceState).where(eq(maintenanceState.key, 'archive-fixture')),
    ).toEqual([{ key: 'archive-fixture', value: '{"throughId":9}', updatedAt: NOW + 1 }])
  })

  test('sparse IDs, mixed channels and numeric projections survive exact range deletion', async () => {
    await seed(h.db)
    const store = originalConstructor(h.db)
    const shared = createTaskNodeEventArchiveStore(h.db)
    expect(await store.maxEventId()).toBe(250_001)
    expect(await store.countAllEvents()).toBe(4)
    expect(await store.averageRecentPayloadBytes(2)).toBe(2)
    expect(await store.averageRecentPayloadBytes(4)).toBe(2.5)
    expect(await store.countEventIds({ afterId: 7, throughId: 11 })).toBe(2)
    expect(await store.countEventIds({ afterId: 7, throughId: 11, nodeRunId: 'archive-a' })).toBe(1)
    expect([...(await store.listDistinctNodeRunIds({ afterId: 7, throughId: 11 }))].sort()).toEqual(
      ['archive-a', 'archive-b'],
    )
    expect(
      [...(await store.countEventsByNodeRunIds(['archive-a', 'archive-b', 'archive-empty']))].sort(
        (a, b) => a.nodeRunId.localeCompare(b.nodeRunId),
      ),
    ).toEqual([
      { nodeRunId: 'archive-a', count: 3 },
      { nodeRunId: 'archive-b', count: 1 },
    ])
    expect(await store.oldestEvent()).toEqual({ id: 7, nodeRunId: 'archive-a' })
    expect(await store.countEventsForNodeRun('archive-a')).toBe(3)
    expect(await store.findTaskIdForNodeRun('archive-empty')).toBe('archive-task')
    const expectedRows = [
      {
        id: 7,
        ts: NOW,
        kind: 'text',
        payload: '雪🌲',
        sessionId: null,
        parentSessionId: null,
      },
      {
        id: 9,
        ts: NOW + 1,
        kind: 'stderr',
        payload: 'tail',
        sessionId: 'session-a',
        parentSessionId: 'parent-a',
      },
    ]
    expect(await store.listOldestEvents('archive-a', 2)).toEqual(expectedRows)
    expect(await shared.listOldestEvents('archive-a', 2)).toEqual(expectedRows)

    await store.deleteNodeRunEventsRange({ nodeRunId: 'archive-a', afterId: 7, throughId: 11 })
    expect(await shared.countAllEvents()).toBe(3)
    expect((await shared.listOldestEvents('archive-a', 10)).map((row) => row.id)).toEqual([
      7, 250_001,
    ])
    expect((await shared.listOldestEvents('archive-b', 10)).map((row) => row.id)).toEqual([11])
    await store.deleteNodeRunEventsThrough('archive-a', 7)
    expect(await shared.countAllEvents()).toBe(2)
    expect(await shared.oldestEvent()).toEqual({ id: 11, nodeRunId: 'archive-b' })
    expect(await shared.countEventIds({ afterId: 250_000, throughId: 250_001 })).toBe(1)
  })
})
