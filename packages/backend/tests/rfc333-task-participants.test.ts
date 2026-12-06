import { o2Ports } from './helpers/o2Closure'
import { composeHumanGateOpenParticipantFactory } from '@/modules/collaboration/composition'
import { epoch2RuntimeTestPorts } from './helpers/epoch2RuntimePorts'
import { nodeRunFixtureColumns } from './helpers/model/nodeRun'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { withO2Closure } from './helpers/o2Closure'
import {
  composeHumanGateTaskLockPort,
  neverPruneTerminalWorkspaces,
} from '@/modules/task-execution/composition'
// RFC-333 T5 — human-gate park/decision participants share one SQLite
// transaction with domain projections, the canonical lifecycle event, exactly
// one continuation intent, and the linked pre-drive rollback effect.

import { humanGateCheckpointProjectionMember } from '@/modules/task-execution/infrastructure/humanGateProjection'
import {
  nodeRunFixture,
  patchNodeRunFixture,
  patchTaskFixture,
  readTaskFixtures,
  taskFixture,
  readNodeRunFixtures,
} from './helpers/model'

import { createTaskRuntimeLifecyclePersistence } from '@/modules/task-execution/composition/taskExecutionPersistence'
import { DrizzleTaskExecutionIntentPersistence } from '@/modules/task-execution/infrastructure/taskExecutionIntentPersistence'
import type { PersistenceDb, PersistenceTx } from '@/platform/persistence/persistenceDb'
import { expect, test } from 'bun:test'
import { eq, inArray, sql } from 'drizzle-orm'

import { describeEachProvider } from './helpers/eachProvider'
import { expectDatabaseFailure } from './helpers/databaseFailure'
import { dropAbortTrigger, installAbortTrigger } from './helpers/faultTrigger'
import { createCollaborationCommandContext } from '@/modules/collaboration/infrastructure/collaborationCommandContext'
import { ClarifyGateOpenPreparation } from '@/modules/collaboration/application/prepareClarifyGateOpen'
import { DatabaseClarifyQuestionSnapshotReader } from '@/modules/collaboration/infrastructure/clarifyQuestionSnapshotReader'
import { DatabaseHumanGateOperationPersistence } from '@/modules/collaboration/infrastructure/humanGateOperationPersistence'
import { databaseSessionFor } from '@/platform/persistence/databaseTransaction'
import { createManualQuestionOpen } from '@/modules/collaboration/application/commandEntries'
// RFC-359 W10：此前这里 import 的是 `infrastructure/sqliteGateContinuationEffectStep`——一份
// **零生产调用方**的同步孪生（生产路径注入的是下面这个中立 step + `DrizzleGateContinuationEffect
// Persistence`，见 `application/drive/humanGateContinuationEffects.ts` 与 `public/participants.ts`）。
// 判据搬到真在跑的那份上；SQL 半边的双引擎对拍在 `rfc359-w4-b1-batch2a-adapters.test.ts` 与
// `rfc359-w8-effect-persistence-conformance.test.ts`（settleGateRollback 三条）里。
import { GateContinuationEffectStep } from '@/modules/task-execution/application/drive/gateContinuationEffectStep'
import { DrizzleGateContinuationEffectPersistence } from '@/modules/task-execution/infrastructure/gateContinuationEffectPersistence'
import { DrizzleTaskExecutionEffectPersistence } from '@/modules/task-execution/infrastructure/taskExecutionEffectPersistence'
import { resolveTaskDriveConfig } from '@/modules/task-execution/application/drive/taskDriveTypes'
import { DatabaseHumanGateTaskLifecyclePersistence } from '@/modules/task-execution/infrastructure/humanGateTaskLifecyclePersistence'
import type { GateWorkspaceRollbackExecutor } from '@/modules/task-execution/application/ports/gateWorkspaceRollback'
import { createTaskExecutionContext } from '@/modules/task-execution/composition/sqliteTaskExecutionContext'

import { acceptHumanGateDecisionTx } from '@/modules/task-execution/infrastructure/taskDecisionParticipant'
import { humanGateNodeProjectionFence } from '@/modules/task-execution/domain/humanGateContinuation'
import {
  encodeLineageSlotPath,
  type LineageSlot,
} from '@/modules/task-execution/domain/executionIntent'
import { createFileWorkspacePresenceQueries } from '@/modules/source-control/composition/workspacePresence'
import { createTaskExecutionTestModule } from './helpers/taskExecutionModule'

const NOW = 1_788_969_900_000

function slotPath(taskId: string): readonly LineageSlot[] {
  return [{ stableNodeKey: 'task-root', frozenOccurrenceKey: taskId, workflowRevision: 1 }]
}

async function seedTask(
  db: PersistenceDb,
  taskId: string,
  status: 'pending' | 'running' | 'awaiting_review' | 'awaiting_human' | 'failed' | 'interrupted',
): Promise<void> {
  await taskFixture(db, {
    id: taskId,
    name: taskId,
    workflowId: 'workflow-rfc333',
    workflowSnapshot: '{"$schema_version":2,"inputs":[],"nodes":[],"edges":[]}',
    workflowVersion: 1,
    repoPath: '/tmp/rfc333',
    worktreePath: '/tmp/rfc333',
    baseBranch: 'main',
    branch: `agent-workflow/${taskId}`,
    status,
    inputs: '{}',
    startedAt: NOW - 1_000,
    executionLineageId: taskId,
    lineageSlotPathJson: encodeLineageSlotPath(slotPath(taskId)),
  })
}

async function seedDecisionNodes(db: PersistenceDb, taskId: string) {
  const sourceNodeRunId = `${taskId}-source`
  const rerunNodeRunId = `${taskId}-rerun`
  await nodeRunFixture(db, [
    {
      id: sourceNodeRunId,
      taskId,
      nodeId: 'writer',
      status: 'canceled',
      retryIndex: 0,
      iteration: 0,
      reviewIteration: 0,
      rerunCause: null,
      supersededByReview: 'rejected',
      rolledBack: false,
      operationGeneration: 0,
      checkpoints: [{ mountPath: '', preSnapshot: 'a'.repeat(40) }],
    },
    {
      id: rerunNodeRunId,
      taskId,
      nodeId: 'writer',
      status: 'pending',
      retryIndex: 1,
      iteration: 0,
      reviewIteration: 0,
      rerunCause: 'review-reject',
      operationGeneration: 0,
    },
  ])

  return { sourceNodeRunId, rerunNodeRunId }
}

async function projectionFence(tx: PersistenceDb, ids: readonly string[]) {
  const rows = await readNodeRunFixtures(tx, { id: { $in: [...ids] } })
  return humanGateNodeProjectionFence(
    rows.map((row) => humanGateCheckpointProjectionMember(row, [''])),
  )
}

async function submitDecision(
  tx: PersistenceTx,
  input: {
    taskId: string
    sourceNodeRunId: string
    rerunNodeRunId: string
    expectedTaskRevision?: number
    expectedFence?: ReturnType<typeof humanGateNodeProjectionFence>
    rollback?: boolean
    module: ReturnType<typeof createTaskExecutionTestModule>
  },
) {
  const ids = [input.sourceNodeRunId, input.rerunNodeRunId]
  return await acceptHumanGateDecisionTx(tx, {
    taskId: input.taskId,
    gate: { kind: 'review', ref: `review:${input.taskId}:1` },
    expectedTaskRevision: input.expectedTaskRevision ?? 1,
    expectedNodeProjection: input.expectedFence ?? (await projectionFence(tx, ids)),
    continuationLineage: {
      sourceNodeRunIds: [input.sourceNodeRunId],
      rerunNodeRunIds: [input.rerunNodeRunId],
    },
    ...(input.rollback === false
      ? {}
      : {
          workspaceRollbackPlan: {
            operationId: `operation:${input.taskId}`,
            planDigest: 'b'.repeat(64),
          },
        }),
    operationId: `operation:${input.taskId}`,
    now: NOW,
  })
}

/**
 * 合一前 `ManualQuestionParkTransaction.settle` 的回答形状是 `{consumed, parked}`；中立端口回答的是
 * `{parked, taskRevision, operationIds, eventRefs}`。这些断言锁的是**结算判据**（认领了几条义务、
 * 有没有停靠），所以在这里折回旧形状，逐条断言原样保留。
 */
function settleShape(settled: {
  readonly parked: boolean
  readonly operationIds: readonly string[]
}): { consumed: number; parked: boolean } {
  return { consumed: settled.operationIds.length, parked: settled.parked }
}

async function prepareOpenOperation(input: { db: PersistenceDb; taskId: string }) {
  const askingNodeRunId = `${input.taskId}-asking`
  await nodeRunFixture(input.db, {
    id: askingNodeRunId,
    taskId: input.taskId,
    nodeId: 'writer',
    status: 'done',
    retryIndex: 0,
    iteration: 0,
  })

  const result = await new ClarifyGateOpenPreparation(
    new DatabaseHumanGateOperationPersistence(
      databaseSessionFor(input.db),
      composeHumanGateTaskLockPort,
      { historyRestrictions: epoch2RuntimeTestPorts(input.db).historyRestrictions },
    ),
    new DatabaseClarifyQuestionSnapshotReader(input.db),
  ).prepare({
    taskId: input.taskId,
    kind: 'self',
    askingNodeId: 'writer',
    askingNodeRunId,
    askingShardKey: null,
    intermediaryNodeId: 'clarify',
    targetConsumerNodeId: null,
    parentNodeRunId: null,
    loopIter: 0,
    iteration: 0,
    questionsJson: '[{"id":"question-1","title":"Question?"}]',
    questions: [{ id: 'question-1', title: 'Question?' }],
    truncationWarningsJson: null,
    sourceSnapshotDigest: 'a'.repeat(64),
    idempotencyKey: `open:${input.taskId}`,
    expectedTaskRevision: 1,
    now: NOW + 1,
  })
  if (result.kind !== 'prepared') throw new Error('expected prepared clarify operation')
  return result
}

/**
 * RFC-359 —— intent 提交走**中立**持久化。
 *
 * 原来这里调的是 `<module>.intents.submit(...)`，那是 `SqliteTaskExecutionIntentStore` 上一层
 * `dbTxSync` 包装（账本 `rfc359-sync-transaction-highwater` 的一条）。它的生产调用方是零
 * ——`sqliteTaskExecutionIntentAdmission.ts` 用的是同类里的 `submitTx`，走别人的事务句柄。
 * 也就是说那条同步事务面只为这几份测试而活。中立孪生
 * `DrizzleTaskExecutionIntentPersistence.submit` 的入参与它**逐字相同**（只少一个 `db`），
 * 语义也相同（准入的跨行不变量走 SERIALIZABLE），所以直接换过来，同步那层随之删除。
 */
function submitIntent(
  db: PersistenceDb,
  input: Parameters<DrizzleTaskExecutionIntentPersistence['submit']>[0],
): ReturnType<DrizzleTaskExecutionIntentPersistence['submit']> {
  return new DrizzleTaskExecutionIntentPersistence(db).submit(input)
}

describeEachProvider('RFC-333 T5 TaskParkTx', (harness) => {
  test('consumes the prepared gate and parks task + lifecycle event in one owned transaction', async () => {
    const db = harness.db
    const taskId = 'task-333-park'
    await seedTask(db, taskId, 'running')
    const module = createTaskExecutionTestModule('daemon-rfc333-park')
    const intent = await submitIntent(db, {
      intentId: 'intent-rfc333-park',
      request: {
        taskId,
        kind: 'launch',
        source: 'internal',
        actorUserId: null,
        expectedTaskRevision: 1,
        scope: {
          executionLineageId: taskId,
          continuationSlotKey: `${taskId}:root`,
          slotPath: slotPath(taskId),
          operationGeneration: 0,
        },
        payload: { v: 1 },
      },
      now: NOW,
    })
    const claimed = await module.claim({ db, intentId: intent.intentId, now: NOW })
    module.claimGate.leave(claimed.permit)
    const opening = await prepareOpenOperation({ db, taskId })
    const prepared = opening.prepared
    const parked = await new DatabaseHumanGateTaskLifecyclePersistence(
      db,
      createTaskRuntimeLifecyclePersistence(db, {
        workspacePresence: createFileWorkspacePresenceQueries(),
        terminalWorkspacePrune: neverPruneTerminalWorkspaces,
      }),
      {
        humanGateOpen: composeHumanGateOpenParticipantFactory(),
        historyRestrictions: epoch2RuntimeTestPorts(db).historyRestrictions,
      },
    ).parkPrepared({
      prepared,
      token: claimed.token,
      now: NOW + 2,
    })

    expect(parked).toMatchObject({
      taskRevision: 2,
      gateRevision: 1,
      nodeProjectionDigest: opening.manifest.nodeProjectionDigest,
      committedEventRef: opening.manifest.committedEventRef,
    })
    // 停靠一次要发两条已提交事件：任务生命周期一条 + collaboration 开门一条。
    expect(parked.eventRefs).toHaveLength(2)
    const { collaborationGateOperations, taskQuestions, committedEvents } = tablesOf(db)
    const { clarifyRounds } = tablesOf(db)
    expect((await readTaskFixtures(db, { id: taskId }))[0]).toMatchObject({
      status: 'awaiting_human',
      lifecycleEventRevision: 2,
    })
    expect(
      (
        await db
          .select()
          .from(collaborationGateOperations)
          .where(eq(collaborationGateOperations.id, prepared.operationId))
      )[0],
    ).toMatchObject({ state: 'completed', resultGateRevision: 1 })
    expect(
      await db.select().from(clarifyRounds).where(eq(clarifyRounds.taskId, taskId)),
    ).toHaveLength(1)
    expect(
      await db.select().from(taskQuestions).where(eq(taskQuestions.taskId, taskId)),
    ).toHaveLength(1)
    expect(
      (
        await db
          .select()
          .from(committedEvents)
          .where(eq(committedEvents.id, `task-lifecycle:${taskId}:2`))
      )[0],
    ).toMatchObject({
      producer: 'task-execution',
      family: 'task-lifecycle',
      aggregateId: taskId,
      deliveryMode: 'dispatchable',
    })
  })

  test('task park failure rolls collaboration consumption back to prepared', async () => {
    const db = harness.db
    const taskId = 'task-333-park-fault'
    await seedTask(db, taskId, 'running')
    const module = createTaskExecutionTestModule('daemon-rfc333-park-fault')
    const intent = await submitIntent(db, {
      request: {
        taskId,
        kind: 'launch',
        source: 'internal',
        actorUserId: null,
        expectedTaskRevision: 1,
        scope: {
          executionLineageId: taskId,
          continuationSlotKey: `${taskId}:root`,
          slotPath: slotPath(taskId),
          operationGeneration: 0,
        },
        payload: { v: 1 },
      },
      now: NOW,
    })
    const claimed = await module.claim({ db, intentId: intent.intentId, now: NOW })
    module.claimGate.leave(claimed.permit)
    const opening = await prepareOpenOperation({ db, taskId })
    const prepared = opening.prepared
    const trigger = {
      name: 'rfc333_fail_task_park',
      table: 'tasks',
      error: 'rfc333-task-park-fault',
      event: 'update' as const,
      columns: ['status'],
    }
    await installAbortTrigger(harness, trigger)

    try {
      await expect(
        new DatabaseHumanGateTaskLifecyclePersistence(
          db,
          createTaskRuntimeLifecyclePersistence(db, {
            workspacePresence: createFileWorkspacePresenceQueries(),
            terminalWorkspacePrune: neverPruneTerminalWorkspaces,
          }),
          {
            humanGateOpen: composeHumanGateOpenParticipantFactory(),
            historyRestrictions: epoch2RuntimeTestPorts(db).historyRestrictions,
          },
        ).parkPrepared({
          prepared,
          token: claimed.token,
          now: NOW + 2,
        }),
      ).rejects.toThrow()
      const { collaborationGateOperations } = tablesOf(db)
      expect((await readTaskFixtures(db, { id: taskId }))[0]?.status).toBe('running')
      expect(
        (
          await db
            .select()
            .from(collaborationGateOperations)
            .where(eq(collaborationGateOperations.id, prepared.operationId))
        )[0]?.state,
      ).toBe('prepared')
    } finally {
      await dropAbortTrigger(harness, trigger)
    }
  })
})

describeEachProvider('RFC-333 T7 manual-question durable park obligation', (harness) => {
  const createManual = (db: PersistenceDb, taskId: string) =>
    createManualQuestionOpen(createCollaborationCommandContext(withO2Closure({ db })), {
      taskId,
      title: 'Investigate this edge case',
      body: 'Re-run the fixer with this instruction.',
      targetNodeId: 'fixer',
      actorUserId: 'user-rfc333',
      now: NOW + 10,
    })

  for (const status of [
    'pending',
    'running',
    'awaiting_review',
    'awaiting_human',
    'failed',
    'interrupted',
  ] as const) {
    test(`create on ${status} preserves task state and records the exact obligation`, async () => {
      const db = harness.db
      const taskId = `task-333-manual-${status}`
      await seedTask(db, taskId, status)
      const created = await createManual(db, taskId)

      const { taskQuestions, collaborationGateOperations } = tablesOf(db)
      expect((await readTaskFixtures(db, { id: taskId }))[0]?.status).toBe(status)
      expect(
        (await db.select().from(taskQuestions).where(eq(taskQuestions.id, created.questionId)))[0],
      ).toMatchObject({
        sourceKind: 'manual',
        roleKind: 'designer',
        stagedBy: 'user-rfc333',
        overrideTargetNodeId: 'fixer',
      })
      expect(
        (
          await db
            .select()
            .from(collaborationGateOperations)
            .where(eq(collaborationGateOperations.id, created.operationId))
        )[0],
      ).toMatchObject({
        state: 'prepared',
        operationKind: 'manual-question-open',
        gateKind: 'questions',
      })
    })
  }

  test('question-row failure rolls the operation insert back in the same transaction', async () => {
    const db = harness.db
    const taskId = 'task-333-manual-create-fault'
    await seedTask(db, taskId, 'running')
    const trigger = {
      name: 'rfc333_fail_manual_question',
      table: 'task_questions',
      error: 'rfc333-manual-question-fault',
    }
    await installAbortTrigger(harness, trigger)
    try {
      await expectDatabaseFailure(() => createManual(db, taskId), 'rfc333-manual-question-fault')
      const { taskQuestions, collaborationGateOperations } = tablesOf(db)
      expect(await db.select().from(taskQuestions).where(eq(taskQuestions.taskId, taskId))).toEqual(
        [],
      )
      expect(
        await db
          .select()
          .from(collaborationGateOperations)
          .where(eq(collaborationGateOperations.taskId, taskId)),
      ).toEqual([])
    } finally {
      await dropAbortTrigger(harness, trigger)
    }
  })

  test('HTTP-side create does not steal the active owner; that owner parks at settle', async () => {
    const db = harness.db
    const taskId = 'task-333-manual-owner-settle'
    await seedTask(db, taskId, 'running')
    const module = createTaskExecutionTestModule('daemon-rfc333-manual')
    const intent = await submitIntent(db, {
      request: {
        taskId,
        kind: 'launch',
        source: 'internal',
        actorUserId: null,
        expectedTaskRevision: 1,
        scope: {
          executionLineageId: taskId,
          continuationSlotKey: `${taskId}:root`,
          slotPath: slotPath(taskId),
          operationGeneration: 0,
        },
        payload: { v: 1 },
      },
      now: NOW,
    })
    const claimed = await module.claim({ db, intentId: intent.intentId, now: NOW })
    module.claimGate.leave(claimed.permit)
    const { taskExecutionOwners, collaborationGateOperations } = tablesOf(db)
    const ownerBefore = (
      await db.select().from(taskExecutionOwners).where(eq(taskExecutionOwners.taskId, taskId))
    )[0]!

    const created = await createManual(db, taskId)
    const ownerAfterCreate = (
      await db.select().from(taskExecutionOwners).where(eq(taskExecutionOwners.taskId, taskId))
    )[0]!
    expect(ownerAfterCreate).toMatchObject({
      ownerId: ownerBefore.ownerId,
      epoch: ownerBefore.epoch,
      revision: ownerBefore.revision,
      state: 'claimed',
    })
    expect((await readTaskFixtures(db, { id: taskId }))[0]?.status).toBe('running')

    const settled = await new DatabaseHumanGateTaskLifecyclePersistence(
      db,
      createTaskRuntimeLifecyclePersistence(db, {
        workspacePresence: createFileWorkspacePresenceQueries(),
        terminalWorkspacePrune: neverPruneTerminalWorkspaces,
      }),
      {
        humanGateOpen: composeHumanGateOpenParticipantFactory(),
        historyRestrictions: epoch2RuntimeTestPorts(db).historyRestrictions,
      },
    )
      .settleManualQuestionParks({ taskId, token: claimed.token, now: NOW + 20 })
      .then(settleShape)
    expect(settled).toEqual({ consumed: 1, parked: true })
    expect((await readTaskFixtures(db, { id: taskId }))[0]).toMatchObject({
      status: 'awaiting_human',
      lifecycleEventRevision: 2,
    })
    expect(
      (
        await db
          .select()
          .from(collaborationGateOperations)
          .where(eq(collaborationGateOperations.id, created.operationId))
      )[0],
    ).toMatchObject({ state: 'completed', resultGateRevision: 1 })
  })

  test('a dispatched question completes its stale obligation without parking', async () => {
    const db = harness.db
    const taskId = 'task-333-manual-dispatched-before-settle'
    await seedTask(db, taskId, 'running')
    const created = await createManual(db, taskId)
    const { taskQuestions, collaborationGateOperations } = tablesOf(db)
    await db
      .update(taskQuestions)
      .set({ dispatchedAt: NOW + 11, dispatchedBy: 'user-rfc333' })
      .where(eq(taskQuestions.id, created.questionId))

    const settled = await new DatabaseHumanGateTaskLifecyclePersistence(
      db,
      createTaskRuntimeLifecyclePersistence(db, {
        workspacePresence: createFileWorkspacePresenceQueries(),
        terminalWorkspacePrune: neverPruneTerminalWorkspaces,
      }),
      {
        humanGateOpen: composeHumanGateOpenParticipantFactory(),
        historyRestrictions: epoch2RuntimeTestPorts(db).historyRestrictions,
      },
    )
      .settleManualQuestionParks({ taskId, now: NOW + 20 })
      .then(settleShape)
    expect(settled).toEqual({ consumed: 1, parked: false })
    expect((await readTaskFixtures(db, { id: taskId }))[0]?.status).toBe('running')
    expect(
      (
        await db
          .select()
          .from(collaborationGateOperations)
          .where(eq(collaborationGateOperations.id, created.operationId))
      )[0]?.state,
    ).toBe('completed')
  })

  test('an auto-dispatch-deferred question yields its park obligation to the runnable predecessor', async () => {
    const db = harness.db
    const taskId = 'task-333-manual-auto-dispatch-deferred'
    await seedTask(db, taskId, 'running')
    const created = await createManual(db, taskId)
    const { taskQuestions, collaborationGateOperations } = tablesOf(db)
    // Regression: a mixed-cause "dispatch all" atomically mints the first
    // handler rerun and marks the lower-priority manual question for automatic
    // dispatch. Parking here, before the DAG can run that predecessor, leaves
    // both obligations waiting on each other forever.
    await db
      .update(taskQuestions)
      .set({ autoDispatchDeferredAt: NOW + 11 })
      .where(eq(taskQuestions.id, created.questionId))

    const settled = await new DatabaseHumanGateTaskLifecyclePersistence(
      db,
      createTaskRuntimeLifecyclePersistence(db, {
        workspacePresence: createFileWorkspacePresenceQueries(),
        terminalWorkspacePrune: neverPruneTerminalWorkspaces,
      }),
      {
        humanGateOpen: composeHumanGateOpenParticipantFactory(),
        historyRestrictions: epoch2RuntimeTestPorts(db).historyRestrictions,
      },
    )
      .settleManualQuestionParks({ taskId, now: NOW + 20 })
      .then(settleShape)

    expect(settled).toEqual({ consumed: 1, parked: false })
    expect((await readTaskFixtures(db, { id: taskId }))[0]?.status).toBe('running')
    expect(
      (
        await db
          .select()
          .from(collaborationGateOperations)
          .where(eq(collaborationGateOperations.id, created.operationId))
      )[0]?.state,
    ).toBe('completed')
  })

  test('awaiting-human obligation survives release until a later owner settle', async () => {
    const db = harness.db
    const taskId = 'task-333-manual-revision-rebase'
    await seedTask(db, taskId, 'awaiting_human')
    const created = await createManual(db, taskId)
    const { collaborationGateOperations } = tablesOf(db)
    const { tasks } = tablesOf(db)
    await patchTaskFixture(
      db,
      { id: taskId },
      { status: 'running', lifecycleEventRevision: sql`${tasks.lifecycleEventRevision} + 3` },
    )

    const settled = await new DatabaseHumanGateTaskLifecyclePersistence(
      db,
      createTaskRuntimeLifecyclePersistence(db, {
        workspacePresence: createFileWorkspacePresenceQueries(),
        terminalWorkspacePrune: neverPruneTerminalWorkspaces,
      }),
      {
        humanGateOpen: composeHumanGateOpenParticipantFactory(),
        historyRestrictions: epoch2RuntimeTestPorts(db).historyRestrictions,
      },
    )
      .settleManualQuestionParks({ taskId, now: NOW + 30 })
      .then(settleShape)
    expect(settled).toEqual({ consumed: 1, parked: true })
    expect((await readTaskFixtures(db, { id: taskId }))[0]).toMatchObject({
      status: 'awaiting_human',
      lifecycleEventRevision: 5,
    })
    expect(
      (
        await db
          .select()
          .from(collaborationGateOperations)
          .where(eq(collaborationGateOperations.id, created.operationId))
      )[0]?.state,
    ).toBe('completed')
  })

  test('final done CAS rolls back when a question lands before its in-tx settle check', async () => {
    const db = harness.db
    const taskId = 'task-333-manual-done-fence'
    await seedTask(db, taskId, 'running')
    await createManual(db, taskId)
    const outcome = await new DatabaseHumanGateTaskLifecyclePersistence(
      db,
      createTaskRuntimeLifecyclePersistence(db, {
        workspacePresence: createFileWorkspacePresenceQueries(),
        terminalWorkspacePrune: neverPruneTerminalWorkspaces,
      }),
      {
        humanGateOpen: composeHumanGateOpenParticipantFactory(),
        historyRestrictions: epoch2RuntimeTestPorts(db).historyRestrictions,
      },
    ).trySetWhenNoManualQuestionParks({
      taskId,
      to: 'done',
      allowedFrom: ['running'],
      reason: 'rfc333-manual-done-fence',
      now: NOW + 40,
    })
    expect(outcome).toEqual({ kind: 'manual-question-pending' })
    expect((await readTaskFixtures(db, { id: taskId }))[0]?.status).toBe('running')
  })
})

describeEachProvider('RFC-333 T5 TaskDecisionParticipantInTx', (harness) => {
  test('commits task event + exactly one intent + linked rollback effect', async () => {
    const db = harness.db
    const taskId = 'task-333-decision'
    await seedTask(db, taskId, 'awaiting_review')
    const ids = await seedDecisionNodes(db, taskId)
    const module = createTaskExecutionTestModule('daemon-rfc333-decision')
    const receipt = await databaseSessionFor(db).transaction(
      async (tx) => await submitDecision(tx, { taskId, ...ids, module }),
    )

    expect(receipt.taskRevision).toBe(2)
    const { taskExecutionIntents, taskExecutionEffects, committedEvents } = tablesOf(db)
    expect((await readTaskFixtures(db, { id: taskId }))[0]).toMatchObject({
      status: 'pending',
      lifecycleEventRevision: 2,
    })
    const intents = await db
      .select()
      .from(taskExecutionIntents)
      .where(eq(taskExecutionIntents.taskId, taskId))

    expect(intents).toHaveLength(1)
    expect(intents[0]).toMatchObject({
      id: receipt.continuationRef,
      kind: 'gate-continuation',
      state: 'pending',
      expectedTaskRevision: 2,
    })
    expect(JSON.parse(intents[0]!.payloadJson)).toMatchObject({
      v: 1,
      operationId: `operation:${taskId}`,
      workspaceRollbackPlan: { planDigest: 'b'.repeat(64) },
    })
    expect(await db.select().from(taskExecutionEffects)).toEqual([
      expect.objectContaining({
        taskId,
        currentIntentId: receipt.continuationRef,
        kind: 'workspace-rollback',
        state: 'open',
        requestHash: 'b'.repeat(64),
        lastAttemptNo: 0,
      }),
    ])
    expect(
      (
        await db
          .select()
          .from(committedEvents)
          .where(eq(committedEvents.id, `task-lifecycle:${taskId}:2`))
      )[0],
    ).toMatchObject({ aggregateId: taskId, eventType: 'task.lifecycle-transitioned.v1' })

    await expect(
      databaseSessionFor(db).transaction(
        async (tx) => await submitDecision(tx, { taskId, ...ids, module }),
      ),
    ).rejects.toThrow()
    expect(await db.select().from(taskExecutionIntents)).toHaveLength(1)
  })

  test('admits one gate successor behind a claimed owner while every other admission stays exclusive', async () => {
    const db = harness.db
    const taskId = 'task-333-decision-handoff'
    await seedTask(db, taskId, 'awaiting_review')
    const ids = await seedDecisionNodes(db, taskId)
    const module = createTaskExecutionTestModule('daemon-rfc333-decision-handoff')
    const launch = await submitIntent(db, {
      intentId: 'intent-rfc333-handoff-owner',
      request: {
        taskId,
        kind: 'launch',
        source: 'internal',
        actorUserId: null,
        expectedTaskRevision: 1,
        scope: {
          executionLineageId: taskId,
          continuationSlotKey: `${taskId}:root`,
          slotPath: slotPath(taskId),
          operationGeneration: 0,
        },
        payload: { v: 1 },
      },
      now: NOW,
    })
    const claimed = await module.claim({ db, intentId: launch.intentId, now: NOW + 1 })
    module.claimGate.leave(claimed.permit)

    await expect(
      submitIntent(db, {
        intentId: 'intent-rfc333-exclusive-conflict',
        request: {
          taskId,
          kind: 'resume',
          source: 'internal',
          actorUserId: null,
          expectedTaskRevision: 1,
          scope: {
            executionLineageId: taskId,
            continuationSlotKey: `${taskId}:root`,
            slotPath: slotPath(taskId),
            operationGeneration: 0,
          },
          payload: { v: 1, reason: 'must-stay-exclusive' },
        },
        now: NOW + 2,
      }),
    ).rejects.toEqual(expect.objectContaining({ code: 'task-continuation-conflict' }))

    const decision = await databaseSessionFor(db).transaction(
      async (tx) => await submitDecision(tx, { taskId, ...ids, module }),
    )
    const { taskExecutionIntents } = tablesOf(db)
    const active = await db
      .select({ id: taskExecutionIntents.id, state: taskExecutionIntents.state })
      .from(taskExecutionIntents)
      .where(inArray(taskExecutionIntents.state, ['pending', 'claimed']))

    expect(active).toHaveLength(2)
    expect(active).toEqual(
      expect.arrayContaining([
        { id: launch.intentId, state: 'claimed' },
        { id: decision.continuationRef, state: 'pending' },
      ]),
    )

    await expect(
      submitIntent(db, {
        intentId: 'intent-rfc333-second-successor',
        admissionMode: 'successor-after-claimed',
        request: {
          taskId,
          kind: 'gate-continuation',
          source: 'internal',
          actorUserId: null,
          expectedTaskRevision: decision.taskRevision,
          scope: {
            executionLineageId: taskId,
            continuationSlotKey: `${taskId}:root`,
            slotPath: slotPath(taskId),
            operationGeneration: 0,
          },
          payload: { v: 1, operationId: 'second-gate-successor' },
        },
        now: NOW + 3,
      }),
    ).rejects.toEqual(expect.objectContaining({ code: 'task-continuation-conflict' }))
  })

  // RFC-359：原本是一个 test 里 `for (const fault of …)` 三轮、每轮自建一个库。拆成
  // `test.each` 三条——双引擎 harness 每个用例给一个干净的库，循环内自建库就没有位置了。
  // 故障注入的触发器两个引擎写法不同（SQLite 直接 RAISE(ABORT)，PostgreSQL 要 plpgsql 函数），
  // 且**必须在 finally 里删掉**：PG 的库是本文件共用的真库，用例之间只清表不回滚 DDL。
  test.each(['projection', 'event', 'intent'] as const)(
    '%s fault rolls prior domain writes back',
    async (fault) => {
      const db = harness.db
      const taskId = `task-333-${fault}-fault`
      await seedTask(db, taskId, 'awaiting_review')
      const ids = await seedDecisionNodes(db, taskId)
      const module = createTaskExecutionTestModule(`daemon-rfc333-${fault}`)
      const oldFence = await projectionFence(db, [ids.sourceNodeRunId, ids.rerunNodeRunId])
      const trigger =
        fault === 'event'
          ? {
              name: 'rfc333_fail_lifecycle_event',
              table: 'committed_events',
              error: 'rfc333-event-fault',
            }
          : fault === 'intent'
            ? {
                name: 'rfc333_fail_continuation_intent',
                table: 'task_execution_intents',
                error: 'rfc333-intent-fault',
              }
            : null
      if (trigger !== null) await installAbortTrigger(harness, trigger)

      try {
        await expect(
          databaseSessionFor(db).transaction(async (tx) => {
            await patchNodeRunFixture(tx, { id: ids.sourceNodeRunId }, { reviewIteration: 1 })
            const fence =
              fault === 'projection'
                ? oldFence
                : await projectionFence(tx, [ids.sourceNodeRunId, ids.rerunNodeRunId])
            return await submitDecision(tx, {
              taskId,
              ...ids,
              module,
              expectedFence: fence,
              rollback: false,
            })
          }),
        ).rejects.toThrow()

        const { taskExecutionIntents, committedEvents } = tablesOf(db)
        const { nodeRuns } = tablesOf(db)
        expect(
          (
            await db
              .select(nodeRunFixtureColumns(db))
              .from(nodeRuns)
              .where(eq(nodeRuns.id, ids.sourceNodeRunId))
          )[0]?.reviewIteration,
        ).toBe(0)
        expect((await readTaskFixtures(db, { id: taskId }))[0]).toMatchObject({
          status: 'awaiting_review',
          lifecycleEventRevision: 1,
        })
        expect(await db.select().from(taskExecutionIntents)).toHaveLength(0)
        expect(await db.select().from(committedEvents)).toHaveLength(0)
      } finally {
        if (trigger !== null) await dropAbortTrigger(harness, trigger)
      }
    },
  )

  test('pre-drive settles the linked effect and projection exactly once before rerun', async () => {
    const db = harness.db
    const taskId = 'task-333-pre-drive'
    await seedTask(db, taskId, 'awaiting_review')
    const ids = await seedDecisionNodes(db, taskId)
    const module = createTaskExecutionTestModule('daemon-rfc333-pre-drive')
    const decision = await databaseSessionFor(db).transaction(
      async (tx) => await submitDecision(tx, { taskId, ...ids, module }),
    )
    const claimed = await module.claim({ db, intentId: decision.continuationRef, now: NOW + 1 })
    module.claimGate.leave(claimed.permit)
    const events: string[] = []
    const executor: GateWorkspaceRollbackExecutor = {
      async loadValidatedPlan(ref) {
        events.push(`load:${ref.operationId}`)
        return { ...ref, resourceKeys: [`workspace:${taskId}`] }
      },
      async executeValidatedPlan(plan) {
        events.push(`act:${plan.operationId}`)
        return {
          rolledBack: true,
          applicationEvidence: 'applied',
          receipt: {
            targetCount: 1,
            failureCount: 0,
            successfulSourceNodeRunIds: [ids.sourceNodeRunId],
            targets: [
              {
                sourceNodeRunId: ids.sourceNodeRunId,
                worktreeDirName: 'repo',
                snapshot: 'snapshot-1',
                ok: true,
              },
            ],
          },
        }
      },
    }
    const step = new GateContinuationEffectStep(
      new DrizzleGateContinuationEffectPersistence(
        db,
        new DrizzleTaskExecutionEffectPersistence(db),
      ),
      executor,
    )
    const execution = createTaskExecutionContext({
      workspacePresence: createFileWorkspacePresenceQueries(),
      terminalWorkspacePrune: neverPruneTerminalWorkspaces,
      humanGateOpen: composeHumanGateOpenParticipantFactory(),
      historyRestrictions: epoch2RuntimeTestPorts(db).historyRestrictions,
      collaborationReads: o2Ports(db).collaborationReads,
      activeUsers: o2Ports(db).memberAdmission.activeUsers,
      recoveryEvents: o2Ports(db).recoveryEvents,
      intentId: decision.continuationRef,
      token: claimed.token,
      db,
    })
    const context = {
      taskId,
      intentKind: claimed.intentKind,
      execution,
      signal: new AbortController().signal,
      runtime: resolveTaskDriveConfig({ appHome: '/tmp/rfc333-pre-drive' }),
    }

    await expect(step.run(context)).resolves.toEqual({ kind: 'ready' })
    await expect(step.run(context)).resolves.toEqual({ kind: 'ready' })
    expect(events).toEqual([`load:operation:${taskId}`, `act:operation:${taskId}`])
    const { taskExecutionEffects, taskExecutionEffectAttempts } = tablesOf(db)
    expect((await db.select().from(taskExecutionEffects))[0]).toMatchObject({
      state: 'succeeded',
      lastAttemptNo: 1,
    })
    expect((await db.select().from(taskExecutionEffectAttempts))[0]).toMatchObject({
      state: 'succeeded',
      applicationEvidence: 'applied',
    })
    expect((await readNodeRunFixtures(db, { id: ids.sourceNodeRunId }))[0]?.rolledBack).toBe(true)
  })

  test('pre-drive preserves the exact legacy task-gate resume variant without weakening RFC-333 payloads', async () => {
    const db = harness.db
    const taskId = 'task-333-legacy-task-gate'
    await seedTask(db, taskId, 'pending')
    const module = createTaskExecutionTestModule('daemon-rfc333-legacy-task-gate')
    const submitted = await submitIntent(db, {
      intentId: 'intent-rfc333-legacy-task-gate',
      request: {
        taskId,
        kind: 'gate-continuation',
        source: 'internal',
        actorUserId: null,
        expectedTaskRevision: 1,
        scope: {
          executionLineageId: taskId,
          continuationSlotKey: `${taskId}:root`,
          slotPath: slotPath(taskId),
          operationGeneration: 0,
        },
        payload: { v: 1, event: 'resume' },
      },
      now: NOW,
    })
    const claimed = await module.claim({ db, intentId: submitted.intentId, now: NOW + 1 })
    module.claimGate.leave(claimed.permit)
    const executor: GateWorkspaceRollbackExecutor = {
      async loadValidatedPlan() {
        throw new Error('legacy task gate must not load a collaboration rollback plan')
      },
      async executeValidatedPlan() {
        throw new Error('legacy task gate must not execute a collaboration rollback plan')
      },
    }
    const step = new GateContinuationEffectStep(
      new DrizzleGateContinuationEffectPersistence(
        db,
        new DrizzleTaskExecutionEffectPersistence(db),
      ),
      executor,
    )
    const context = {
      taskId,
      intentKind: claimed.intentKind,
      execution: createTaskExecutionContext({
        workspacePresence: createFileWorkspacePresenceQueries(),
        terminalWorkspacePrune: neverPruneTerminalWorkspaces,
        humanGateOpen: composeHumanGateOpenParticipantFactory(),
        historyRestrictions: epoch2RuntimeTestPorts(db).historyRestrictions,
        collaborationReads: o2Ports(db).collaborationReads,
        activeUsers: o2Ports(db).memberAdmission.activeUsers,
        recoveryEvents: o2Ports(db).recoveryEvents,
        intentId: submitted.intentId,
        token: claimed.token,
        db,
      }),
      signal: new AbortController().signal,
      runtime: resolveTaskDriveConfig({ appHome: '/tmp/rfc333-legacy-task-gate' }),
    }

    await expect(step.run(context)).resolves.toEqual({ kind: 'ready' })

    const { taskExecutionIntents } = tablesOf(db)
    await db
      .update(taskExecutionIntents)
      .set({ payloadJson: '{"event":"resume","extra":true,"v":1}' })
      .where(eq(taskExecutionIntents.id, submitted.intentId))

    await expect(step.run(context)).rejects.toThrow('invalid-human-gate-continuation-payload')
  })
})
