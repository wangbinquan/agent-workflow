// RFC-359 W16: preserve the two real lifecycle writers while sharing their
// CAS -> companion -> committed-event sequence. These cases first ran against
// the separate implementations; both writers now drive the shared sequence
// asynchronously, and a transaction observes its own uncommitted rows only
// through its own tx.
//
// RFC-359：本文件此前还锁过「同一个 program 用 `driveSyncProgram` 解释时保持同步返回」。
// 那条判据锁的是**实现机制**，而 `taskLifecycleWriteSequence` 的同步解释随
// `appendTaskLifecycleTransitionCommittedEventTx`（整个 `taskLifecycleEventParticipant.ts`）
// 一起退役——生产侧再没有同步调用方。通用的「一份 program 两种解释」契约仍由
// `tests/rfc359-committed-append-program-conformance.test.ts` 看守。

import {
  type TaskFixtureSpec,
  patchTaskFixture,
  readTaskFixtures,
  taskFixture,
  workflowFixture,
} from './helpers/model'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { queryRows, queryWrite } from '@/platform/persistence/queryHelpers'
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { canonicalJson } from '@agent-workflow/shared'
import { eq } from 'drizzle-orm'

import { createInMemoryDb } from './helpers/sqliteDatabase'
import type { DbClient } from '@/platform/persistence/sqlite/databaseClient'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { databaseSessionFor } from '@/platform/persistence/databaseTransaction'
import { transitionHumanGateTask } from '@/modules/task-execution/infrastructure/humanGateTaskTransition'
import type { TaskNodeChangeV1 } from '@/modules/task-execution/domain/taskLifecycleCommittedEvent'
import { writeTaskRuntimeLifecycleInTx } from '@/modules/task-execution/infrastructure/taskRuntimeLifecyclePersistence'
import { attachAfterCommitEventPump } from '@/platform/events/committed/runtime'
import type { CommittedEventRef } from '@/platform/events/committed/types'
import { setTaskStatus } from '@/modules/task-execution/infrastructure/taskLifecycle'
import { sha256Hex } from '@/platform/contracts/hash'
import { describeEachProvider } from './helpers/eachProvider'
import { neverPruneTerminalWorkspaces } from '@/modules/task-execution/composition'

// RFC-537: a test's pump rides on the database it publishes on; every attached pump is released after the test.
const pumpReleases: Array<() => void> = []
function attachTestPump(db: object, pump: Parameters<typeof attachAfterCommitEventPump>[1]): void {
  pumpReleases.push(attachAfterCommitEventPump(db, pump))
}
function releaseTestPumps(): void {
  for (const release of pumpReleases.splice(0)) release()
}

const NOW = 1_700_000_000_250
const INITIAL: TaskNodeChangeV1 = {
  nodeRunId: 'run-initial',
  nodeId: 'node-initial',
  status: 'done',
  cause: 'initial',
}
const ADDED: TaskNodeChangeV1 = {
  nodeRunId: 'run-added',
  nodeId: 'node-added',
  status: 'canceled',
  cause: null,
}

async function seedTask(
  db: PersistenceDb,
  id: string,
  extra: Partial<TaskFixtureSpec> = {},
): Promise<void> {
  const workflowId = `workflow-${id}`
  const { committedEventFamilyCutovers } = tablesOf(db)
  await workflowFixture(db, { id: workflowId, name: workflowId, definition: '{}' })
  await taskFixture(db, {
    id,
    name: id,
    workflowId,
    workflowSnapshot: '{}',
    workflowVersion: 1,
    repoPath: '/repo',
    worktreePath: '',
    baseBranch: 'main',
    branch: `task/${id}`,
    status: 'running',
    inputs: '{}',
    startedAt: NOW - 1_000,
    runningSince: NOW - 100,
    runningMs: 50,
    lifecycleEventRevision: 4,
    errorSummary: 'previous-error',
    executionLineageId: id,
    lineageSlotPathJson: canonicalJson([
      { stableNodeKey: 'task-root', frozenOccurrenceKey: id, workflowRevision: 1 },
    ]),
    ...extra,
  })
  await db
    .update(committedEventFamilyCutovers)
    .set({ epoch: 7, changedAt: NOW, changeRef: 'lifecycle-sequence-test' })
    .where(eq(committedEventFamilyCutovers.family, 'task-lifecycle'))
}

async function taskRow(db: PersistenceDb, id: string) {
  const row = (await readTaskFixtures(db, { id }))[0]
  if (row === undefined) throw new Error(`missing fixture task ${id}`)
  return row
}

async function durableRows(db: PersistenceDb) {
  const { committedEvents, committedEventAggregateHeads, committedEventDeliveries } = tablesOf(db)
  return {
    events: await db.select().from(committedEvents).orderBy(committedEvents.id),
    heads: await db.select().from(committedEventAggregateHeads),
    deliveries: await db
      .select()
      .from(committedEventDeliveries)
      .orderBy(committedEventDeliveries.consumerId),
  }
}

const writeInput = (taskId: string) =>
  ({
    taskId,
    from: 'running',
    to: 'done',
    now: NOW,
    workspacePruneDecision: { prune: false },
    previousErrorSummary: 'previous-error',
  }) satisfies Parameters<typeof writeTaskRuntimeLifecycleInTx>[1]

describe('RFC-359 lifecycle native writer contract', () => {
  let db: DbClient

  beforeEach(async () => {
    db = createInMemoryDb()
    await seedTask(db, 'native')
  })

  afterEach(() => {
    releaseTestPumps()
    db.$client.close()
  })

  // RFC-359：同步的 `transitionHumanGateTaskTx` 已随整条同步人工门链退役
  //（`bindTaskDecisionParticipantInTx` → `LegacyHumanGateTaskLifecycle` → 它 → `writeTaskStatusTx`，
  // 生产侧一直零消费者）。原判据里那句 `expect(result).not.toBeInstanceOf(Promise)` 锁的是
  // **实现机制**（「这一份是同步的」），机制退役它就该跟着走；判据真正承重的那半句——
  // 「外层抛错要把 CAS 与事件一起回滚」——是**产品行为**，改锁在中立的
  // `transitionHumanGateTask` 上，与生产路径一致。
  test('human-gate CAS and event roll back together when the outer transaction throws', async () => {
    const before = await taskRow(db, 'native')
    const sentinel = new Error('native outer rollback')
    await expect(
      databaseSessionFor(db).transaction(async (tx) => {
        const result = await transitionHumanGateTask(tx, {
          taskId: 'native',
          expectedTaskRevision: 4,
          transition: 'park-review',
          now: NOW,
          nodeChanges: [INITIAL],
        })
        expect(result).toMatchObject({
          from: 'running',
          to: 'awaiting_review',
          taskRevision: 5,
          eventRefs: [{ eventId: 'task-lifecycle:native:5' }],
        })
        const { committedEvents } = tablesOf(tx)
        expect((await readTaskFixtures(tx, { id: 'native' }))[0]?.status).toBe('awaiting_review')
        expect(await tx.select().from(committedEvents)).toHaveLength(1)
        throw sentinel
      }),
    ).rejects.toBe(sentinel)
    expect(await taskRow(db, 'native')).toEqual(before)
    expect(await durableRows(db)).toEqual({ events: [], heads: [], deliveries: [] })
  })

  test('legacy companion is synchronous and defer runs after commit with the original receipt', async () => {
    const order: string[] = []
    const deferred: CommittedEventRef[] = []
    attachTestPump(db, {
      async publishNow() {
        order.push('unexpected-publish')
      },
      nudge() {},
    })
    const result = await setTaskStatus({
      db,
      terminalWorkspacePrune: neverPruneTerminalWorkspaces,
      taskId: 'native',
      to: 'done',
      allowedFrom: ['running'],
      now: NOW,
      reason: 'native-companion',
      // RFC-359：`setTaskStatus` 的写事务已经搬到中立的显式边界，`onTransitionTx` 因此收到的是
      // `PersistenceTx`——判据一字未改，只是每条语句都要 await（同步 drizzle 面上
      // `.get()` / `.all()` 直接返回值，中立面上返回的是 thenable）。
      async onTransitionTx(tx, transition, collector) {
        order.push('companion')
        expect(transition).toEqual({ from: 'running', to: 'done' })
        const { committedEvents } = tablesOf(tx)
        expect((await readTaskFixtures(tx, { id: 'native' }))[0]?.status).toBe('done')
        expect(await tx.select().from(committedEvents)).toEqual([])
        await patchTaskFixture(tx, { id: 'native' }, { name: 'companion-written' })
        collector.addNodeChanges([ADDED])
      },
      deferCommittedEventPublication(refs) {
        order.push('defer')
        expect(db.$client.inTransaction).toBe(false)
        const { committedEvents } = tablesOf(db)
        expect(queryRows(db.select().from(committedEvents))).toHaveLength(1)
        deferred.push(...refs)
      },
    })
    expect(result).toEqual({ from: 'running', to: 'done' })
    expect(order).toEqual(['companion', 'defer'])
    expect(deferred).toMatchObject([{ eventId: 'task-lifecycle:native:5' }])
    expect((await taskRow(db, 'native')).name).toBe('companion-written')
    const [event] = (await durableRows(db)).events
    expect(JSON.parse(event?.payloadJson ?? 'null').payload.nodeChanges).toEqual([ADDED])
  })

  test('legacy companion failure preserves the error and rolls back before defer or publication', async () => {
    const before = await taskRow(db, 'native')
    const sentinel = new Error('native companion failed')
    let publications = 0
    await expect(
      setTaskStatus({
        db,
        terminalWorkspacePrune: neverPruneTerminalWorkspaces,
        taskId: 'native',
        to: 'done',
        allowedFrom: ['running'],
        now: NOW,
        reason: 'native-rollback',
        onTransitionTx(tx) {
          queryWrite(patchTaskFixture(tx, { id: 'native' }, { name: 'must-rollback' }))
          throw sentinel
        },
        deferCommittedEventPublication() {
          publications += 1
        },
      }),
    ).rejects.toBe(sentinel)
    expect(publications).toBe(0)
    expect(await taskRow(db, 'native')).toEqual(before)
    expect(await durableRows(db)).toEqual({ events: [], heads: [], deliveries: [] })
  })
})

describeEachProvider('RFC-359 lifecycle physical write sequence', (harness) => {
  test('CAS, accounting, companion, collector and complete event persist on the same transaction', async () => {
    await seedTask(harness.db, 'complete')
    const before = await taskRow(harness.db, 'complete')
    const initial = [INITIAL]
    const result = await harness.session.transaction(async (tx) => {
      const changed = await writeTaskRuntimeLifecycleInTx(tx, {
        ...writeInput('complete'),
        expectedLifecycleRevision: 4,
        extra: {
          finishedAt: NOW,
          errorSummary: null,
          errorMessage: 'diagnostic',
          failedNodeId: 'failed-node',
          sourceTerminationFence: 'closed',
          sourceTerminationEffectRev: 3,
        },
        workspacePruneDecision: { prune: true, cause: 'webhook-terminal' },
        sourceTerminationEffectRef: 'source-effect',
        committedEventIdentity: {
          operationRef: 'operation',
          eventGroupId: 'group',
          eventGroupOrdinal: 2,
          correlationRef: 'correlation',
          causationRef: 'cause',
        },
        nodeChanges: initial,
        async onTransitionTx(companionTx, transition, collector) {
          expect(companionTx).toBe(tx)
          expect(transition).toEqual({ from: 'running', to: 'done' })
          expect((await taskRow(companionTx, 'complete')).status).toBe('done')
          expect((await durableRows(companionTx)).events).toEqual([])
          await patchTaskFixture(companionTx, { id: 'complete' }, { name: 'companion-written' })
          collector.addNodeChanges([ADDED])
        },
      })
      expect((await durableRows(tx)).events).toHaveLength(1)
      return changed
    })
    expect(initial).toEqual([INITIAL])
    expect(result).toMatchObject({
      lifecycleEventRevision: 5,
      eventRef: { eventId: 'task-lifecycle:complete:5', aggregate: { seq: 1 } },
    })
    expect(await taskRow(harness.db, 'complete')).toEqual({
      ...before,
      status: 'done',
      name: 'companion-written',
      runningMs: 150,
      runningSince: null,
      lifecycleEventRevision: 5,
      finishedAt: NOW,
      errorSummary: null,
      errorMessage: 'diagnostic',
      failedNodeId: 'failed-node',
      sourceTerminationFence: 'closed',
      sourceTerminationEffectRev: 3,
      workspacePruningAt: NOW,
      workspacePruneCause: 'webhook-terminal',
    })
    const payloadJson = canonicalJson({
      eventId: 'task-lifecycle:complete:5',
      eventGroupId: 'group',
      eventGroupOrdinal: 2,
      type: 'task.lifecycle-transitioned.v1',
      schemaVersion: 1,
      producer: 'task-execution',
      family: 'task-lifecycle',
      aggregate: { kind: 'task', id: 'complete', seq: 1 },
      operationRef: 'operation',
      correlationRef: 'correlation',
      causationRef: 'cause',
      occurredAt: new Date(NOW).toISOString(),
      payload: {
        taskId: 'complete',
        lifecycleRevision: 5,
        previousStatus: 'running',
        status: 'done',
        updatedAt: new Date(NOW).toISOString(),
        errorSummary: null,
        nodeChanges: [INITIAL, ADDED],
        workspacePruneClaim: {
          claimedAt: new Date(NOW).toISOString(),
          cause: 'webhook-terminal',
        },
        sourceTerminationEffectRef: 'source-effect',
        continuationHandoff: false,
      },
    })
    const durable = await durableRows(harness.db)
    expect(durable.events).toEqual([
      {
        id: 'task-lifecycle:complete:5',
        eventGroupId: 'group',
        eventGroupOrdinal: 2,
        producer: 'task-execution',
        family: 'task-lifecycle',
        eventType: 'task.lifecycle-transitioned.v1',
        schemaVersion: 1,
        aggregateKind: 'task',
        aggregateId: 'complete',
        aggregateSeq: 1,
        operationRef: 'operation',
        correlationRef: 'correlation',
        causationRef: 'cause',
        occurredAt: NOW,
        payloadJson,
        payloadDigest: sha256Hex(payloadJson),
        deliveryMode: 'dispatchable',
        producerEpoch: 7,
        createdAt: NOW,
      },
    ])
    expect(durable.deliveries.map(({ consumerId, state }) => ({ consumerId, state }))).toEqual([
      { consumerId: 'event-center.task-lifecycle', state: 'pending' },
      // RFC-633 §2.3：运行统计投影按任务置标记的持久消费者，同样必须在投递名单上。
      { consumerId: 'observation-projection-task', state: 'pending' },
      { consumerId: 'task-child-budget', state: 'pending' },
      { consumerId: 'task-execution-watch', state: 'pending' },
      // RFC-366：任务执行结束的记忆提炼消费者。它**必须**在这张投递名单上——
      // 只建定义不登记 manifest 的话，事件照常提交、这条永远收不到（2026-09-21
      // 的 nightly 抓到过，见 `committed-event-consumer-delivery-parity` 守卫）。
      { consumerId: 'task-terminal-distill-enqueue', state: 'pending' },
      { consumerId: 'task-terminal-gate-close', state: 'pending' },
      { consumerId: 'task-workspace-prune-nudge', state: 'pending' },
    ])
  })

  test('omitted error summary survives; explicit null clears it and a new stretch does not add parked time', async () => {
    await seedTask(harness.db, 'accounting', { status: 'pending', runningSince: null })
    await harness.session.transaction(async (tx) => {
      await writeTaskRuntimeLifecycleInTx(tx, {
        ...writeInput('accounting'),
        from: 'pending',
        to: 'running',
      })
      expect(await taskRow(tx, 'accounting')).toMatchObject({
        runningMs: 50,
        runningSince: NOW,
        errorSummary: 'previous-error',
      })
      await writeTaskRuntimeLifecycleInTx(tx, {
        ...writeInput('accounting'),
        to: 'awaiting_human',
        now: NOW + 200,
        extra: { errorSummary: null },
      })
      expect(await taskRow(tx, 'accounting')).toMatchObject({
        runningMs: 250,
        runningSince: null,
        errorSummary: null,
      })
      const { events } = await durableRows(tx)
      expect(events.map((row) => JSON.parse(row.payloadJson).payload.errorSummary)).toEqual([
        'previous-error',
        null,
      ])
    })
  })

  test.each([
    { name: 'status changed', row: { status: 'pending' }, input: {} },
    { name: 'revision changed', row: {}, input: { expectedLifecycleRevision: 3 } },
    { name: 'revival during prune', row: { workspacePruningAt: 1 }, input: { isRevival: true } },
    { name: 'revival after prune', row: { workspacePrunedAt: 1 }, input: { isRevival: true } },
    {
      name: 'duplicate prune claim',
      row: { workspacePruningAt: 1, workspacePruneCause: 'webhook-terminal' },
      input: { workspacePruneDecision: { prune: true, cause: 'webhook-terminal' } },
    },
  ] satisfies readonly {
    name: string
    row: Partial<TaskFixtureSpec>
    input: Partial<Parameters<typeof writeTaskRuntimeLifecycleInTx>[1]>
  }[])('$name stops before companion and event', async ({ row, input }) => {
    await seedTask(harness.db, 'miss', row)
    const before = await taskRow(harness.db, 'miss')
    let companions = 0
    const result = await harness.session.transaction((tx) =>
      writeTaskRuntimeLifecycleInTx(tx, {
        ...writeInput('miss'),
        ...input,
        async onTransitionTx() {
          companions += 1
        },
      }),
    )
    expect(result).toBeNull()
    expect(companions).toBe(0)
    expect(await taskRow(harness.db, 'miss')).toEqual(before)
    expect(await durableRows(harness.db)).toEqual({ events: [], heads: [], deliveries: [] })
  })

  test('companion failure keeps the exact error and rolls back both real writes', async () => {
    await seedTask(harness.db, 'rollback')
    const before = await taskRow(harness.db, 'rollback')
    const sentinel = new Error('async companion failed')
    await expect(
      harness.session.transaction((tx) =>
        writeTaskRuntimeLifecycleInTx(tx, {
          ...writeInput('rollback'),
          async onTransitionTx(companionTx) {
            await patchTaskFixture(companionTx, { id: 'rollback' }, { name: 'must-rollback' })
            throw sentinel
          },
        }),
      ),
    ).rejects.toBe(sentinel)
    expect(await taskRow(harness.db, 'rollback')).toEqual(before)
    expect(await durableRows(harness.db)).toEqual({ events: [], heads: [], deliveries: [] })
  })

  test('append awaits the companion release; a later outer throw rolls back its completed event', async () => {
    await seedTask(harness.db, 'handshake')
    const before = await taskRow(harness.db, 'handshake')
    const entered = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const order: string[] = []
    const sentinel = new Error('outer rollback after append')
    await expect(
      harness.session.transaction(async (tx) => {
        const writing = writeTaskRuntimeLifecycleInTx(tx, {
          ...writeInput('handshake'),
          async onTransitionTx(companionTx) {
            order.push('entered')
            entered.resolve()
            await release.promise
            await patchTaskFixture(companionTx, { id: 'handshake' }, { name: 'released' })
            order.push('completed')
          },
        })
        await entered.promise
        expect((await taskRow(tx, 'handshake')).status).toBe('done')
        expect((await durableRows(tx)).events).toEqual([])
        expect(order).toEqual(['entered'])
        release.resolve()
        const result = await writing
        order.push('returned')
        expect(result?.eventRef).toMatchObject({ eventId: 'task-lifecycle:handshake:5' })
        expect(order).toEqual(['entered', 'completed', 'returned'])
        expect((await taskRow(tx, 'handshake')).name).toBe('released')
        expect((await durableRows(tx)).events).toHaveLength(1)
        throw sentinel
      }),
    ).rejects.toBe(sentinel)
    expect(await taskRow(harness.db, 'handshake')).toEqual(before)
    expect(await durableRows(harness.db)).toEqual({ events: [], heads: [], deliveries: [] })
  })

  test('current routing commits the CAS and companion with a dispatchable receipt', async () => {
    await seedTask(harness.db, 'legacy', { runningSince: null })
    const { committedEventFamilyCutovers } = tablesOf(harness.db)
    await harness.db
      .update(committedEventFamilyCutovers)
      .set({ epoch: 9 })
      .where(eq(committedEventFamilyCutovers.family, 'task-lifecycle'))
    let companions = 0
    const result = await harness.session.transaction((tx) =>
      writeTaskRuntimeLifecycleInTx(tx, {
        ...writeInput('legacy'),
        async onTransitionTx() {
          companions += 1
        },
      }),
    )
    expect(result).toMatchObject({
      lifecycleEventRevision: 5,
      eventRef: { deliveryMode: 'dispatchable', producerEpoch: 9 },
    })
    expect(companions).toBe(1)
    expect(await taskRow(harness.db, 'legacy')).toMatchObject({
      status: 'done',
      runningMs: 50,
      runningSince: null,
    })
    expect((await durableRows(harness.db)).events).toHaveLength(1)
  })
})
