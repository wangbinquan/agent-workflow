import { taskExecutionParticipants } from './taskExecutionParticipantBindings'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { and, eq } from 'drizzle-orm'

import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import {
  createCollaborationDurableConsumerDefinitions,
  collaborationCommittedEventCodec,
  createCollaborationWsProjector,
  createCollaborationCommittedEventProjection,
} from '@/modules/collaboration/composition/committedEvents'
import {
  createTaskLifecycleDurableConsumerDefinitions,
  taskLifecycleCommittedEventCodec,
} from '@/modules/task-execution/composition/committedEvents'
import { createDatabaseTaskLifecycleWsProjector } from '@/modules/task-execution/infrastructure/taskLifecycleWsProjection'
import { createAfterCommitEventPump } from '@/platform/events/committed/afterCommitEventPump'
import {
  combineCommittedEventCodecRegistries,
  createCommittedEventDispatcher,
} from '@/platform/events/committed/dispatcherWorker'
import { createCommittedEventProjectionLedger } from '@/platform/events/committed/types'
import { attachAfterCommitEventPump } from '@/platform/events/committed/runtime'
import { createCommittedEventDeliveryPersistence } from '@/platform/events/committed/deliveryPersistence'
import { createSqliteMemoryDistillEnqueuer } from './memoryDistill'
import { workflowNameExpression } from '@/modules/resource-catalog/infrastructure/executionResourceQueries'
import type { TasksListRealtimeTopic } from '@/modules/task-execution/composition'
import type { TaskRealtimeTopic } from '@/modules/task-execution/infrastructure/realtimeTopics'
import { testTaskRealtimeTopic, testTasksListRealtimeTopic } from './realtimeTopics'

async function enableCollaborationCutover(db: PersistenceDb): Promise<void> {
  const { committedEventFamilyCutovers } = tablesOf(db)
  await db
    .update(committedEventFamilyCutovers)
    .set({ epoch: 2, changedAt: Date.now(), changeRef: 'test-harness' })
    .where(
      and(
        eq(committedEventFamilyCutovers.producer, 'collaboration'),
        eq(committedEventFamilyCutovers.epoch, 1),
      ),
    )
}

/** Install only the synchronous projection half of the RFC-341 bootstrap for
 * broadcaster-boundary tests. Durable consumer behavior has its own worker
 * harnesses; these tests need deterministic frame delivery in-process.
 * RFC-669: both projectors publish their task frames on `realtime` — a case that reads them passes the topic it
 * subscribes on (or its application's `realtimeTopics.task`); the default is a fresh topic nobody reads. RFC-671: the
 * same for the lifecycle projector's task list frames (`tasksList`). */
export async function installCommittedEventProjectionHarness(
  db: PersistenceDb,
  realtime: TaskRealtimeTopic = testTaskRealtimeTopic(),
  tasksList: TasksListRealtimeTopic = testTasksListRealtimeTopic(),
): Promise<() => void> {
  await enableCollaborationCutover(db)
  const codecs = combineCommittedEventCodecRegistries(
    taskLifecycleCommittedEventCodec,
    collaborationCommittedEventCodec,
  )
  // RFC-537: the pump rides on this test's database (the writers publish on the database they committed to).
  return attachAfterCommitEventPump(
    db,
    createAfterCommitEventPump({
      persistence: createCommittedEventDeliveryPersistence(db),
      codecs,
      projectors: [
        createDatabaseTaskLifecycleWsProjector(db, workflowNameExpression, realtime, tasksList),
        createCollaborationWsProjector(
          createCollaborationCommittedEventProjection(db, taskExecutionParticipants),
          realtime,
        ),
      ],
      nudgeDispatcher() {},
    }),
  )
}

export interface CommittedEventDeliveryTestHarness {
  /** Drain the same durable consumer definitions used by daemon bootstrap. */
  drain(maxSteps?: number): Promise<void>
  dispose(): void
}

function durableTestConsumers(db: PersistenceDb) {
  const memoryDistill = createSqliteMemoryDistillEnqueuer(db)
  const events = {
    async observe(input: { readonly dedupeKey: string }) {
      return { eventId: input.dedupeKey, duplicate: false, deliveryCount: 0, deliveryIds: [] }
    },
  }
  return [
    ...createTaskLifecycleDurableConsumerDefinitions({
      isProductionTask: async () => true,
      markStatistics: async () => undefined,
      events,
      terminalGates: { run: async () => undefined },
      async notifyChildBudget() {},
      async notifyExecutionWatch() {},
      workspaces: { isTaskActive: () => false, finalizeClaimedWorkspace: async () => undefined },
      // RFC-366: this harness only exercises delivery bookkeeping; the distill
      // enqueue has its own coverage in rfc366-task-terminal-consumer.test.ts.
      async enqueueTaskRunDistill() {},
    }),
    ...createCollaborationDurableConsumerDefinitions({
      markStatistics: async () => undefined,
      events,
      nudgeContinuation() {},
      async enqueueReviewDistill(input) {
        await memoryDistill.enqueue({
          sourceKind: 'review',
          sourceEventId: input.sourceEventId,
          taskId: input.taskId,
        })
      },
    }),
  ]
}

/** Drain only durable effects without installing or replaying any WS
 * projector. Useful when a test already owns a task-lifecycle projection
 * pump but needs to observe the later durable consumer boundary. */
export async function drainCommittedEventDeliveriesForTests(
  db: PersistenceDb,
  maxSteps = 256,
): Promise<void> {
  await enableCollaborationCutover(db)
  const dispatcher = createCommittedEventDispatcher({
    persistence: createCommittedEventDeliveryPersistence(db),
    workerId: 'committed-event-test-drain',
    codecs: combineCommittedEventCodecRegistries(
      taskLifecycleCommittedEventCodec,
      collaborationCommittedEventCodec,
    ),
    consumers: durableTestConsumers(db),
    maxAttempts: () => 1,
  })
  await dispatcher.drain(maxSteps)
}

/** Full RFC-341 test composition for legacy service tests that assert a
 * durable consumer effect (currently review distill) as well as immediate WS
 * projection. The caller chooses the deterministic drain point; request
 * services never run durable consumers inline. */
export async function installCommittedEventDeliveryHarness(
  db: PersistenceDb,
  realtime: TaskRealtimeTopic = testTaskRealtimeTopic(),
  tasksList: TasksListRealtimeTopic = testTasksListRealtimeTopic(),
): Promise<CommittedEventDeliveryTestHarness> {
  await enableCollaborationCutover(db)
  const codecs = combineCommittedEventCodecRegistries(
    taskLifecycleCommittedEventCodec,
    collaborationCommittedEventCodec,
  )
  const projectors = [
    createDatabaseTaskLifecycleWsProjector(db, workflowNameExpression, realtime, tasksList),
    createCollaborationWsProjector(
      createCollaborationCommittedEventProjection(db, taskExecutionParticipants),
      realtime,
    ),
  ]
  const projectionLedger = createCommittedEventProjectionLedger()
  const dispatcher = createCommittedEventDispatcher({
    persistence: createCommittedEventDeliveryPersistence(db),
    workerId: 'committed-event-test-harness',
    codecs,
    consumers: [...durableTestConsumers(db), ...projectors],
    projectionLedger,
    maxAttempts: () => 1,
  })
  const release = attachAfterCommitEventPump(
    db,
    createAfterCommitEventPump({
      persistence: createCommittedEventDeliveryPersistence(db),
      codecs,
      projectors,
      projectionLedger,
      nudgeDispatcher() {},
    }),
  )
  return {
    async drain(maxSteps = 256) {
      await dispatcher.drain(maxSteps)
    },
    dispose() {
      release()
    },
  }
}
