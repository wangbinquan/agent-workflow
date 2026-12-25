import { readTaskFixtures, taskFixture, workflowFixture } from './helpers/model'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { first } from '@/platform/persistence/queryHelpers'
import { expect, test } from 'bun:test'
import { eq } from 'drizzle-orm'

import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { DrizzleTaskRuntimeLifecyclePersistence } from '@/modules/task-execution/infrastructure/taskRuntimeLifecyclePersistence'
import { describeEachProvider } from './helpers/eachProvider'
import { composeEventCenter, standaloneEventCenterSelections } from './helpers/eventCenter'
import {
  createTaskLifecycleDurableConsumerDefinitions,
  taskLifecycleCommittedEventCodec,
} from '@/modules/task-execution/application/taskLifecycleConsumers'
import { taskLifecycleEventCatalogJson } from '@/modules/task-execution/public/events'
import {
  TASK_LIFECYCLE_SOURCE_REF,
  TASK_STATUS_CHANGED_EVENT_REF,
} from '@/modules/task-execution/application/taskLifecycleEvents'
import { createCommittedEventDispatcher } from '@/platform/events/committed/dispatcherWorker'
import { createCommittedEventDeliveryPersistence } from '@/platform/events/committed/deliveryPersistence'
import { neverPruneTerminalWorkspaces } from '@/modules/task-execution/composition'
async function setTaskStatus({
  db,
  ...input
}: Parameters<DrizzleTaskRuntimeLifecyclePersistence['trySet']>[0] & {
  readonly db: PersistenceDb
}): Promise<void> {
  if (
    !(await new DrizzleTaskRuntimeLifecyclePersistence(db, neverPruneTerminalWorkspaces).trySet(
      input,
    ))
  ) {
    throw new Error('task-lifecycle-fixture-transition-lost-cas')
  }
}

describeEachProvider('RFC-310 task lifecycle publication through RFC-341', (providerHarness) => {
  test('commits the canonical event with the status CAS and multicasts independent deliveries', async () => {
    const db = providerHarness.db
    let now = 10_000
    let ordinal = 0
    const eventCenter = await composeEventCenter({
      ...standaloneEventCenterSelections(),
      db,
      typePackageDescriptorJsons: [taskLifecycleEventCatalogJson],
      automation: { kind: 'observation-only' },
      now: () => now,
      id: () => `task-event-resource-${++ordinal}`,
    })
    const { committedEvents, committedEventDeliveries, eventRecords } = tablesOf(db)
    await workflowFixture(db, {
      id: 'workflow-1',
      name: 'Lifecycle fixture',
      definition: '{}',
      createdAt: now,
      updatedAt: now,
    })
    await taskFixture(db, {
      id: 'task-1',
      name: 'Lifecycle fixture',
      workflowId: 'workflow-1',
      workflowSnapshot: '{}',
      repoPath: '/tmp/repo',
      worktreePath: '/tmp/worktree',
      baseBranch: 'main',
      branch: 'agent-workflow/task-1',
      status: 'running',
      inputs: '{}',
      startedAt: now,
      executionLineageId: 'task-1',
      lineageSlotPathJson: JSON.stringify([
        { stableNodeKey: 'task-root', frozenOccurrenceKey: 'task-1', workflowRevision: null },
      ]),
    })

    const subscribers = ['parent-work', 'audit-projection'].map((subscriberRef) => ({
      kind: 'system' as const,
      subscriberRef,
    }))
    for (const subscriber of subscribers) {
      await eventCenter.participant.subscribe({
        eventTypeRef: TASK_STATUS_CHANGED_EVENT_REF,
        subject: { typeId: 'platform.task', subjectRef: 'task-1' },
        subscriber,
      })
    }

    now += 1
    await setTaskStatus({
      db,
      taskId: 'task-1',
      to: 'failed',
      allowedFrom: ['running'],
      now,
      reason: 'lifecycle event fixture',
    })
    expect((await readTaskFixtures(db, { id: 'task-1' }))[0]).toMatchObject({
      status: 'failed',
      lifecycleEventRevision: 2,
    })
    const committed = await first(
      db.select().from(committedEvents).where(eq(committedEvents.id, 'task-lifecycle:task-1:2')),
    )
    expect(committed).toMatchObject({
      id: 'task-lifecycle:task-1:2',
      eventType: 'task.lifecycle-transitioned.v1',
      deliveryMode: 'dispatchable',
      producerEpoch: 2,
    })
    expect(
      await db
        .select()
        .from(committedEventDeliveries)
        .where(eq(committedEventDeliveries.eventId, committed!.id)),
    ).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          consumerId: 'event-center.task-lifecycle',
          state: 'pending',
          attemptCount: 0,
        }),
      ]),
    )

    const dispatcher = createCommittedEventDispatcher({
      persistence: createCommittedEventDeliveryPersistence(db),
      workerId: 'task-lifecycle-test',
      codecs: taskLifecycleCommittedEventCodec,
      consumers: createTaskLifecycleDurableConsumerDefinitions({
        isProductionTask: async () => true,
        markStatistics: async () => undefined,
        events: eventCenter.commands,
        terminalGates: { run: async () => undefined },
        async notifyChildBudget() {},
        async notifyExecutionWatch() {},
        workspaces: { isTaskActive: () => false, finalizeClaimedWorkspace: async () => undefined },
        async enqueueTaskRunDistill() {},
      }),
      now: () => now,
    })
    expect((await dispatcher.drain()).madeProgress).toBeTrue()

    const parentDelivery = await eventCenter.participant.pendingDeliveries(subscribers[0]!, 10)
    const auditDelivery = await eventCenter.participant.pendingDeliveries(subscribers[1]!, 10)
    expect(parentDelivery).toHaveLength(1)
    expect(auditDelivery).toHaveLength(1)
    expect(parentDelivery[0]).toMatchObject({
      eventTypeRef: TASK_STATUS_CHANGED_EVENT_REF,
      sourceRef: TASK_LIFECYCLE_SOURCE_REF,
      subject: { typeId: 'platform.task', subjectRef: 'task-1' },
    })
    const eventDocument = JSON.parse(
      (await first(
        db
          .select({ summaryJson: eventRecords.summaryJson })
          .from(eventRecords)
          .where(eq(eventRecords.id, parentDelivery[0]!.eventId)),
      ))!.summaryJson,
    ) as { triggerContext: unknown }
    expect(eventDocument.triggerContext).toMatchObject({
      contract: { namespace: 'task' },
      trigger: { task: { task_id: 'task-1', status: 'failed', previous_status: 'running' } },
    })
    expect(parentDelivery[0]!.eventId).toBe(auditDelivery[0]!.eventId)
    expect(parentDelivery[0]!.deliveryId).not.toBe(auditDelivery[0]!.deliveryId)
    await eventCenter.participant.acceptDelivery(parentDelivery[0]!.deliveryId)
    expect(await eventCenter.participant.pendingDeliveries(subscribers[0]!, 10)).toEqual([])
    expect(await eventCenter.participant.pendingDeliveries(subscribers[1]!, 10)).toHaveLength(1)
  })
})
