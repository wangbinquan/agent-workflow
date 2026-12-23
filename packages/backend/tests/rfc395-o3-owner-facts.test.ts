import { tablesOf } from '@/platform/persistence/sessionTables'
import { eq } from 'drizzle-orm'
// RFC-395 II-b package O3: real-engine compatibility for Task-owned workspace, usage and Doctor facts.
import { expect, test } from 'bun:test'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import type { NativeDatabaseReadSource } from '@/platform/persistence/nativeReadSource'
import {
  createTaskInsightSnapshotQuery,
  createTaskResourceLimitFacts,
  createTaskStatusCounts,
  composeSystemOperationsTaskPorts,
} from '@/modules/task-execution/composition'
// RFC-477: the usage reader left task-execution public with the policy that was its only outside consumer.
import { readTaskResourceUsage } from '@/modules/task-execution/application/taskResourceUsage'
import { taskMountKeysReader } from '@/modules/task-execution/infrastructure/taskCheckpointPersistence'
import { describeEachProvider } from './helpers/eachProvider'
import { taskFixture, taskRepoFixture, nodeRunFixture, patchTaskFixture } from './helpers/model'

async function seedTask(db: PersistenceDb, id: string) {
  await taskFixture(db, {
    id,
    workflowId: 'o3-workflow',
    workflowSnapshot: '{}',
    inputs: '{}',
    repoPath: '/repo',
    worktreePath: '/work/' + id,
    baseBranch: 'main',
    branch: 'task/' + id,
    status: 'running',
    startedAt: 1,
    baseCommit: 'base',
    runningMs: 10000,
    runningSince: null,
  })
}

/** The mounts a checkpoint is written for. */
const mountPaths = async (db: PersistenceDb, taskId: string) =>
  (await taskMountKeysReader.list(db, taskId)).map((mount) => mount.mountPath)

describeEachProvider('RFC-395 II-b O3 owner facts', (harness) => {
  test('workspace preserves the root fallback, missing rows and NULL-first timeline', async () => {
    const db = harness.db
    await seedTask(db, 'workspace')
    await nodeRunFixture(db, [
      {
        id: 'started',
        taskId: 'workspace',
        nodeId: 'n',
        status: 'done',
        startedAt: 10,
        checkpoints: [{ mountPath: '', preSnapshot: 'saved' }],
        wrapperProgressJson: ' { "x": 1 } ',
      },
      { id: 'pending', taskId: 'workspace', nodeId: 'pending', status: 'pending', startedAt: null },
      {
        id: 'wrapper',
        taskId: 'workspace',
        nodeId: 'w',
        status: 'done',
        startedAt: 20,
        wrapperProgressJson: JSON.stringify({ kind: 'git', baseline: 'wb', phase: 'awaiting' }),
      },
    ])
    // RFC-730: the task insight snapshot replaced the code-workspace queries (same task / mount / node-run reads).
    const queries = createTaskInsightSnapshotQuery(db)
    expect(await queries.find('missing')).toBeNull()
    expect(await queries.find('missing', { nodeRuns: true })).toBeNull()
    expect<unknown>((await queries.find('workspace'))?.repos).toEqual([
      { mountPath: '', worktreePath: '/work/workspace', baseCommit: 'base' },
    ])
    expect((await queries.find('workspace'))?.nodeRuns).toBeUndefined()
    expect(await mountPaths(db, 'workspace')).toEqual([''])
    const runs = (await queries.find('workspace', { nodeRuns: true }))?.nodeRuns ?? []
    expect(runs.map((run) => run.id)).toEqual(['pending', 'started', 'wrapper'])
    expect(runs[1]?.checkpoints).toEqual([{ mountPath: '', preSnapshot: 'saved' }])
    // The wrapper progress arrives decoded: only a git wrapper's recorded baseline.
    expect(runs.map((run) => run.wrapperBaseline)).toEqual([null, null, 'wb'])
    expect(runs).toHaveLength(3)
  })

  test('explicit mounts keep ordinal order and per-mount checkpoint values', async () => {
    const db = harness.db
    await seedTask(db, 'mounts')
    await taskRepoFixture(db, [
      {
        taskId: 'mounts',
        repoIndex: 2,
        mountPath: 'z',
        repoPath: '/repo/z',
        branch: 'z',
        worktreePath: '/work/mounts/z',
        baseCommit: 'z-base',
      },
      {
        taskId: 'mounts',
        repoIndex: 0,
        mountPath: 'a',
        repoPath: '/repo/a',
        branch: 'a',
        worktreePath: '/work/mounts/a',
        baseCommit: null,
      },
    ])
    await nodeRunFixture(db, {
      id: 'mount-run',
      taskId: 'mounts',
      nodeId: 'n',
      status: 'done',
      checkpoints: [
        { mountPath: 'a', preSnapshot: '' },
        { mountPath: 'z', preSnapshot: 'z-saved' },
      ],
    })
    const queries = createTaskInsightSnapshotQuery(db)
    expect(await mountPaths(db, 'mounts')).toEqual(['a', 'z'])
    expect<unknown>((await queries.find('mounts'))?.repos).toEqual([
      { mountPath: 'a', worktreePath: '/work/mounts/a', baseCommit: null },
      { mountPath: 'z', worktreePath: '/work/mounts/z', baseCommit: 'z-base' },
    ])
    const runs = (await queries.find('mounts', { nodeRuns: true }))?.nodeRuns ?? []
    expect(runs.find((run) => run.id === 'mount-run')?.checkpoints).toEqual([
      { mountPath: 'a', preSnapshot: '' },
      { mountPath: 'z', preSnapshot: 'z-saved' },
    ])
  })

  test('human-wait decoding retains malformed/NULL/future-clock accounting and stored bytes', async () => {
    const db = harness.db
    await seedTask(db, 'parent')
    await seedTask(db, 'child')
    await patchTaskFixture(db, { id: 'child' }, { status: 'awaiting_human' })
    const payloads = [
      'not-json',
      'null',
      ' {"callHumanWaitMs":1000,"callHumanWaitSince":9000} ',
      '{"callHumanWaitMs":-1,"callHumanWaitSince":30000}',
      null,
    ]
    for (const [index, wrapperProgressJson] of payloads.entries()) {
      await nodeRunFixture(db, {
        id: 'wait-' + index,
        taskId: 'parent',
        nodeId: 'call-' + index,
        status: 'done',
        childTaskId: 'child',
        wrapperProgressJson,
        tokTotal: index,
      })
    }
    const facts = createTaskResourceLimitFacts(db)
    expect(
      (await facts.callHumanWaits('parent'))
        .map((row) => ({ ...row }))
        .sort(
          (a, b) => a.accumulatedMs - b.accumulatedMs || (a.openSince ?? 0) - (b.openSince ?? 0),
        ),
    ).toEqual([
      { childTaskId: 'child', accumulatedMs: 0, openSince: null },
      { childTaskId: 'child', accumulatedMs: 0, openSince: null },
      { childTaskId: 'child', accumulatedMs: 0, openSince: null },
      { childTaskId: 'child', accumulatedMs: 0, openSince: 30000 },
      { childTaskId: 'child', accumulatedMs: 1000, openSince: 9000 },
    ])
    expect(await readTaskResourceUsage(facts, 'parent', 10000)).toEqual({
      effectiveRunningMs: 8000,
      totalTokens: 10,
    })
    expect(await readTaskResourceUsage(facts, 'missing', 10000)).toBeNull()
    expect(await facts.listTaskStatuses([])).toEqual([])
    const { nodeRuns, nodeRunRuntimeStates } = tablesOf(db)
    expect(
      (
        await db
          .select({ value: nodeRunRuntimeStates.wrapperProgressJson })
          .from(nodeRuns)
          .leftJoin(nodeRunRuntimeStates, eq(nodeRunRuntimeStates.nodeRunId, nodeRuns.id))
          .orderBy(nodeRuns.seq)
      ).map((row) => row.value),
    ).toEqual(payloads)
  })

  test('Doctor keeps its native read handle and shares the Task status-count owner with health', async () => {
    const db = harness.db
    for (const status of [
      'interrupted',
      'failed',
      'awaiting_review',
      'awaiting_human',
      'running',
      'done',
    ] as const) {
      await seedTask(db, status)
      await patchTaskFixture(
        db,
        { id: status },
        { status, autoRecoverySuspended: status === 'failed' },
      )
    }
    const binding = harness.applicationBinding
    const source =
      binding.provider === 'sqlite'
        ? { provider: 'sqlite' as const, db: binding.db.$client }
        : { provider: 'postgresql' as const, pool: binding.runtime.providerPool() }
    expect(await composeSystemOperationsTaskPorts().countLifecycleStates(source)).toEqual({
      interrupted: 1,
      failed: 1,
      awaitingReview: 1,
      awaitingHuman: 1,
      quarantined: 1,
      openAlerts: 0,
    })
    expect(await createTaskStatusCounts(db).countRunningTasks()).toBe(1)
  })
})

// O's native-handle dispatch must reject future providers before touching their handles.
test('Doctor lifecycle counts reject unsupported providers for either native handle shape', async () => {
  for (const source of [
    {
      provider: 'unsupported',
      db: {
        query: () => {
          throw new Error('unexpected query')
        },
      },
    },
    {
      provider: 'unsupported',
      pool: {
        unsafe: () => {
          throw new Error('unexpected query')
        },
      },
    },
  ]) {
    await expect(
      composeSystemOperationsTaskPorts().countLifecycleStates(
        source as unknown as NativeDatabaseReadSource,
      ),
    ).rejects.toThrow('unhandled database provider: unsupported')
  }
})
