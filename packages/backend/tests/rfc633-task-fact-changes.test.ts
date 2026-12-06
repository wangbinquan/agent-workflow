// RFC-633 §2.3 / D7 / D8 (design/RFC-633-observability-complete-live-statistics/design.md) —
// task-execution's event-less write sites tell the session's "facts changed" sink, after commit.
//
// Why this test exists: the statistics projection re-reads a task when something about it
// changed. Most changes arrive as committed events (the durable consumer marks the task), but a
// minted node run, a node-run status CAS, an owner transfer, a gate-run cancel and an opened or
// resolved lifecycle alert carry none — they used to emit, at most, an in-process frame. Each of
// these now announces the task through the sink task-execution's composition attaches to the
// session's database (`infrastructure/taskFactChanges.ts`), and only once the transaction it
// belongs to has committed: a rolled-back write is never announced, and a database without a
// sink (tools, tests, the maintenance Worker) stays silent.
import { afterEach, expect, test } from 'bun:test'

import type {
  ProcessFactChange,
  ProcessFactChangeSink,
} from '@/platform/contracts/processFactChanges'
import { attachTaskFactChanges } from '@/modules/task-execution/composition/processFacts'
import { createNodeRunMintParticipantInTx } from '@/modules/task-execution/infrastructure/nodeRunMintParticipant'
import { setNodeRunStatusTx } from '@/modules/task-execution/infrastructure/nodeRunLifecycleTransition'
import { createHumanGatePersistenceParticipantInTx } from '@/modules/task-execution/infrastructure/humanGatePersistenceParticipant'
import { createTaskRecoveryOperations } from '@/modules/task-execution/infrastructure/taskRecoveryOperations'
import { createRecoveryEventRows } from '@/modules/system-operations/composition/recoveryEventRows'
import { taskAggregateWrite } from '@/modules/task-execution/infrastructure/taskDefinitionWriteParticipant'
import { encodeLineageSlotPath } from '@/modules/task-execution/domain/executionIntent'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { describeEachProvider } from './helpers/eachProvider'
import { nodeRunFixture, taskFixture, workflowFixture } from './helpers/model'
import { withTargetMintIdentity } from './helpers/rfc395Mint'

const TASK_ID = 'task_rfc633_facts'
const NOW = 1_788_969_612_066
const DEFINITION = '{"$schema_version":4,"inputs":[],"nodes":[],"edges":[],"outputs":[]}'

async function seedTask(db: PersistenceDb): Promise<void> {
  await workflowFixture(db, {
    id: 'wf_rfc633_facts',
    name: 'rfc633',
    description: '',
    definition: DEFINITION,
    version: 1,
    schemaVersion: 4,
  })
  await taskFixture(db, {
    id: TASK_ID,
    name: 'rfc633',
    workflowId: 'wf_rfc633_facts',
    workflowSnapshot: DEFINITION,
    repoPath: '/tmp/aw-rfc633',
    worktreePath: '',
    baseBranch: 'main',
    branch: `agent-workflow/${TASK_ID}`,
    status: 'running',
    inputs: '{}',
    startedAt: NOW,
    executionLineageId: TASK_ID,
    lineageSlotPathJson: encodeLineageSlotPath([
      { stableNodeKey: 'task-root', frozenOccurrenceKey: TASK_ID, workflowRevision: null },
    ]),
  })
}

/** A sink that records what it was told, and whether a transaction was still open then. */
function recordingSink(): ProcessFactChangeSink & { readonly changes: ProcessFactChange[] } {
  const changes: ProcessFactChange[] = []
  return { changes, changed: (change) => void changes.push(change) }
}

const detaches: Array<() => void> = []
afterEach(() => {
  for (const detach of detaches.splice(0)) detach()
})

function attach(db: PersistenceDb) {
  const sink = recordingSink()
  detaches.push(attachTaskFactChanges(db, sink))
  return sink
}

describeEachProvider('RFC-633 task-execution fact changes', (harness) => {
  test('a minted node run is announced after the commit, never for a rolled-back mint', async () => {
    await seedTask(harness.db)
    const sink = attach(harness.db)
    const mint = (id: string) =>
      withTargetMintIdentity({
        role: 'node-attempt',
        syntheticKind: null,
        id,
        taskId: TASK_ID,
        nodeId: 'node-a',
        status: 'pending',
        cause: 'initial',
      })
    await harness.session.transaction(async (tx) => {
      await taskAggregateWrite.lockTaskAggregateRoot(tx, TASK_ID)
      await createNodeRunMintParticipantInTx(tx).mint(mint('01RFC633000000000000000001'))
      // Inside the transaction nothing has been told yet.
      expect(sink.changes).toEqual([])
    })
    expect(sink.changes).toEqual([{ taskIds: [TASK_ID], urgency: 'live' }])

    await expect(
      harness.session.transaction(async (tx) => {
        await taskAggregateWrite.lockTaskAggregateRoot(tx, TASK_ID)
        await createNodeRunMintParticipantInTx(tx).mint(mint('01RFC633000000000000000002'))
        throw new Error('roll the mint back')
      }),
    ).rejects.toThrow('roll the mint back')
    expect(sink.changes).toHaveLength(1)
  })

  test('a node-run status CAS is announced once its transaction commits', async () => {
    await seedTask(harness.db)
    await nodeRunFixture(harness.db, {
      id: 'run-rfc633-cas',
      taskId: TASK_ID,
      nodeId: 'node-b',
      status: 'running',
      startedAt: NOW,
    })
    const sink = attach(harness.db)
    await harness.session.transaction(async (tx) => {
      await taskAggregateWrite.lockTaskAggregateRoot(tx, TASK_ID)
      await setNodeRunStatusTx({
        tx,
        nodeRunId: 'run-rfc633-cas',
        to: 'done',
        allowedFrom: ['running'],
        extra: { identity: { finishedAt: NOW + 1 } },
      })
      expect(sink.changes).toEqual([])
    })
    expect(sink.changes).toEqual([{ taskIds: [TASK_ID], urgency: 'live' }])
  })

  test('an owner transfer and a gate-run cancel are announced; a cancel that found nothing is not', async () => {
    await seedTask(harness.db)
    await nodeRunFixture(harness.db, {
      id: 'run-rfc633-gate',
      taskId: TASK_ID,
      nodeId: 'review-node',
      status: 'awaiting_review',
      startedAt: NOW,
    })
    const sink = attach(harness.db)
    await harness.session.transaction(async (tx) => {
      const gate = createHumanGatePersistenceParticipantInTx(tx)
      await gate.transferTaskOwner(TASK_ID, null)
      await gate.cancelTaskGateRuns({ taskId: TASK_ID, now: NOW + 2, cause: 'rfc633' })
      expect(sink.changes).toEqual([])
    })
    expect(sink.changes).toEqual([
      { taskIds: [TASK_ID], urgency: 'live' },
      { taskIds: [TASK_ID], urgency: 'live' },
    ])
    await harness.session.transaction(async (tx) => {
      await createHumanGatePersistenceParticipantInTx(tx).cancelTaskGateRuns({
        taskId: TASK_ID,
        now: NOW + 3,
        cause: 'rfc633-again',
      })
    })
    expect(sink.changes).toHaveLength(2)
  })

  test('the lifecycle alert writer announces opened and resolved alerts', async () => {
    await seedTask(harness.db)
    const sink = attach(harness.db)
    const operations = createTaskRecoveryOperations(
      harness.db,
      {} as never,
      createRecoveryEventRows,
    )
    await operations.reconcileStuckAlerts({
      taskIds: [TASK_ID],
      ownedRules: ['S1'],
      findings: [{ taskId: TASK_ID, rule: 'S1', detail: { reason: 'rfc633' } }],
      now: NOW,
      promotionAfterMs: 60_000,
    })
    expect(sink.changes).toEqual([{ taskIds: [TASK_ID], urgency: 'live' }])
    // Same finding, not yet promotable: nothing changed, nothing told.
    await operations.reconcileStuckAlerts({
      taskIds: [TASK_ID],
      ownedRules: ['S1'],
      findings: [{ taskId: TASK_ID, rule: 'S1', detail: { reason: 'rfc633' } }],
      now: NOW + 1,
      promotionAfterMs: 60_000,
    })
    expect(sink.changes).toHaveLength(1)
    // The finding went away: the alert is resolved and announced.
    await operations.reconcileStuckAlerts({
      taskIds: [TASK_ID],
      ownedRules: ['S1'],
      findings: [],
      now: NOW + 2,
      promotionAfterMs: 60_000,
    })
    expect(sink.changes).toEqual([
      { taskIds: [TASK_ID], urgency: 'live' },
      { taskIds: [TASK_ID], urgency: 'live' },
    ])
  })

  test('without an attached sink nothing is told, and a detach restores that', async () => {
    await seedTask(harness.db)
    await nodeRunFixture(harness.db, {
      id: 'run-rfc633-silent',
      taskId: TASK_ID,
      nodeId: 'node-c',
      status: 'running',
      startedAt: NOW,
    })
    const sink = recordingSink()
    const detach = attachTaskFactChanges(harness.db, sink)
    detach()
    await harness.session.transaction(async (tx) => {
      await taskAggregateWrite.lockTaskAggregateRoot(tx, TASK_ID)
      await setNodeRunStatusTx({
        tx,
        nodeRunId: 'run-rfc633-silent',
        to: 'done',
        allowedFrom: ['running'],
      })
    })
    expect(sink.changes).toEqual([])
    // A detach of a sink that is no longer the attached one leaves the current one in place.
    const current = attach(harness.db)
    detach()
    await createHumanGatePersistenceParticipantInTx(harness.db).transferTaskOwner(TASK_ID, null)
    expect(current.changes).toEqual([{ taskIds: [TASK_ID], urgency: 'live' }])
  })
})
