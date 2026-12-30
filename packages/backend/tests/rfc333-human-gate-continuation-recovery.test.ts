import {
  noTaskFails,
  recordRounds,
  uncheckedOutcomes,
  uncheckedRounds,
} from './helpers/jobOutcomes'
import { openReadonlySqliteDatabase } from '@/platform/persistence/sqlite/readonlySqliteDatabase'
import { testTaskCommandContext } from './helpers/taskCommandContext'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { __resetRecoveryCountersForTest } from '@/platform/health/recoveryCounters'
import { createReviewDecisionCommand } from '@/modules/collaboration/infrastructure/reviewDecisionCommand'
import { autoResumeInterruptedTasks } from '@/modules/task-execution/application/recovery/autoResume'
import { createTaskExecutionContext } from '@/modules/task-execution/application/taskExecutionContext'
import { createRoomContinuation } from '@/modules/task-execution/application/drive/roomContinuation'
import { createPollingDaemonRuntimeHandleFactory } from '@/bootstrap/daemonProviderRuntimeHandles'
import type { RoomWakeRef } from '@/modules/task-execution/application/ports/roomWake'
import { createLogger } from '@/platform/logging/logger'
import type { DirectAuthenticatedAuthority } from '@/modules/identity-access/public/participants'
import { buildActor } from './helpers/auth/actor'
import { createTestDb } from './helpers/testDatabase'
import { REVIEW_OWNER, seedReviewRound } from './helpers/reviewDecisionFixture'
import { ROOM_GOLDEN_USERS, seedRoomGoldenWorld } from './helpers/workgroupTaskRoomGoldens'
import { composeTestWorkgroupTaskRoom } from './helpers/workgroupTaskRoom'
import { loadWorkgroupTaskState } from './helpers/legacyWorkgroupState'
import { recovery, recoveryPersistence } from './helpers/recoveryAdministration'
import { humanGateNodeProjectionFence } from '@/modules/task-execution/domain/humanGateContinuation'
import {
  createVerifiedStopProof,
  createWorkerIdentity,
} from '@/modules/task-execution/domain/ownership'
import { composeHumanGateOpenParticipantFactory } from '@/modules/collaboration/composition'
import { epoch2RuntimeTestPorts } from './helpers/epoch2RuntimePorts'
import { o2Ports, withO2Closure } from './helpers/o2Closure'
// RFC-333/RFC-375 — pending continuations recover through the live managed worker.
import { nodeRunFixture, readNodeRunFixtures, readTaskFixtures, taskFixture } from './helpers/model'
import { insertOne } from '@/platform/persistence/singleInsert'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { first } from '@/platform/persistence/queryHelpers'
import {
  createHumanGateContinuationWorkerDefinition,
  type PendingHumanGateContinuation,
} from '@/modules/collaboration/application/humanGateContinuationWorker'
import { describeEachProvider } from './helpers/eachProvider'
import { runOneCycle } from './helpers/managedWorkerCycle'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { afterEach, expect, test } from 'bun:test'
import { eq } from 'drizzle-orm'

import { DrizzleTaskExecutionIntentPersistence } from '@/modules/task-execution/infrastructure/taskExecutionIntentPersistence'
import { reapOrphanRuns } from '@/modules/task-execution/infrastructure/local/orphanRunReap'
import { createTaskExecutionPersistence } from '../src/modules/task-execution/composition/taskExecutionPersistence'
import { neverPruneTerminalWorkspaces } from '@/modules/task-execution/composition'

const NOW = 1_788_969_900_000

async function seedTask(db: PersistenceDb, taskId: string): Promise<void> {
  await taskFixture(db, {
    id: taskId,
    name: taskId,
    workflowId: 'workflow-rfc333-recovery',
    workflowSnapshot: '{"$schema_version":2,"inputs":[],"nodes":[],"edges":[]}',
    workflowVersion: 1,
    repoPath: '/tmp/rfc333-recovery',
    worktreePath: '/tmp/rfc333-recovery',
    baseBranch: 'main',
    branch: `agent-workflow/${taskId}`,
    status: 'pending',
    inputs: '{}',
    startedAt: NOW,
    executionLineageId: taskId,
    // RFC-395 II-a: run fixtures now derive lineage; an empty path was never a valid mint input.
    lineageSlotPathJson: JSON.stringify([
      { stableNodeKey: 'task-root', frozenOccurrenceKey: taskId, workflowRevision: null },
    ]),
  })
}

async function seedIntent(
  db: PersistenceDb,
  input: {
    id: string
    taskId: string
    kind: 'gate-continuation' | 'resume'
    state: 'pending' | 'claimed'
    source?: 'internal' | 'rest'
    createdAt: number
    payloadJson?: string
  },
): Promise<void> {
  await seedTask(db, input.taskId)
  const { taskExecutionIntents } = tablesOf(db)
  await insertOne(db, taskExecutionIntents, {
    id: input.id,
    taskId: input.taskId,
    kind: input.kind,
    state: input.state,
    source: input.source ?? 'internal',
    requestHash: input.id.padEnd(64, '0').slice(0, 64),
    payloadJson: input.payloadJson ?? '{"v":1}',
    executionLineageId: input.taskId,
    continuationSlotKey: `${input.taskId}:root`,
    slotPathJson: JSON.stringify([
      { stableNodeKey: 'task-root', frozenOccurrenceKey: input.taskId, workflowRevision: null },
    ]),
    operationGeneration: 0,
    expectedTaskRevision: 1,
    createdAt: input.createdAt,
    ...(input.state === 'claimed' ? { claimedAt: input.createdAt + 1, claimedEpoch: 1 } : {}),
    updatedAt: input.createdAt,
  })
}

describeEachProvider('RFC-333 pending human-gate continuation recovery', (harness) => {
  test('boot orphan reap preserves the exact pending task/run owned by a pending gate intent', async () => {
    const db = harness.db
    await seedIntent(db, {
      id: 'intent-gate-before-wake',
      taskId: 'task-gate-before-wake',
      kind: 'gate-continuation',
      state: 'pending',
      createdAt: NOW,
    })
    const { taskExecutionIntents } = tablesOf(db)
    await nodeRunFixture(db, {
      id: 'run-gate-before-wake',
      taskId: 'task-gate-before-wake',
      nodeId: 'designer',
      status: 'pending',
      retryIndex: 0,
      iteration: 1,
    })

    expect(
      await reapOrphanRuns(
        createTaskExecutionPersistence(db, {
          terminalWorkspacePrune: neverPruneTerminalWorkspaces,
          humanGateOpen: composeHumanGateOpenParticipantFactory(),
          historyRestrictions: epoch2RuntimeTestPorts(db).historyRestrictions,
          collaborationReads: o2Ports(db).collaborationReads,
          activeUsers: o2Ports(db).memberAdmission.activeUsers,
          recoveryEvents: o2Ports(db).recoveryEvents,
        }).recoveryAdministration,
      ),
    ).toEqual({ tasks: 0, runs: 0 })
    expect(
      (
        await readTaskFixtures(db, { id: 'task-gate-before-wake' }).then((rows) =>
          rows.map((row) => ({ status: row.status })),
        )
      )[0],
    ).toEqual({ status: 'pending' })
    expect(
      (
        await readNodeRunFixtures(db, { id: 'run-gate-before-wake' }).then((rows) =>
          rows.map((row) => ({ status: row.status })),
        )
      )[0],
    ).toEqual({ status: 'pending' })
    expect(
      await first(
        db
          .select({ state: taskExecutionIntents.state })
          .from(taskExecutionIntents)
          .where(eq(taskExecutionIntents.id, 'intent-gate-before-wake')),
      ),
    ).toEqual({ state: 'pending' })
  })

  test('boot orphan reap fences an interrupted owner row without consuming its pending RFC-333 successor', async () => {
    const db = harness.db
    const taskId = 'task-gate-owner-before-wake'
    const continuationRef = 'intent-gate-owner-before-wake'
    await seedIntent(db, {
      id: continuationRef,
      taskId,
      kind: 'gate-continuation',
      state: 'pending',
      createdAt: NOW,
      payloadJson: JSON.stringify({
        v: 1,
        gate: { kind: 'clarify', ref: `clarify:${taskId}:0` },
        operationId: 'operation-gate-owner-before-wake',
        expectedNodeProjection: { digest: 'a'.repeat(64), memberCount: 0 },
        continuationLineage: { sourceNodeRunIds: [], rerunNodeRunIds: [] },
      }),
    })
    const { nodeRuns, taskExecutionIntents } = tablesOf(db)
    await nodeRunFixture(db, [
      {
        id: 'run-gate-old-owner',
        taskId,
        nodeId: 'designer-old-owner',
        status: 'running',
        retryIndex: 0,
        iteration: 0,
        startedAt: NOW - 1,
      },
      {
        id: 'run-gate-pending-successor',
        taskId,
        nodeId: 'designer-successor',
        status: 'pending',
        retryIndex: 0,
        iteration: 1,
      },
    ])

    expect(
      await reapOrphanRuns(
        createTaskExecutionPersistence(db, {
          terminalWorkspacePrune: neverPruneTerminalWorkspaces,
          humanGateOpen: composeHumanGateOpenParticipantFactory(),
          historyRestrictions: epoch2RuntimeTestPorts(db).historyRestrictions,
          collaborationReads: o2Ports(db).collaborationReads,
          activeUsers: o2Ports(db).memberAdmission.activeUsers,
          recoveryEvents: o2Ports(db).recoveryEvents,
        }).recoveryAdministration,
        {
          killStaleRunProcessTree: async () => 'no-pid',
        },
      ),
    ).toEqual({ tasks: 0, runs: 1 })
    expect(
      (
        await readTaskFixtures(db, { id: taskId }).then((rows) =>
          rows.map((row) => ({ status: row.status })),
        )
      )[0],
    ).toEqual({ status: 'pending' })
    expect(
      await db
        .select({ id: nodeRuns.id, status: nodeRuns.status })
        .from(nodeRuns)
        .where(eq(nodeRuns.taskId, taskId))
        .orderBy(nodeRuns.id),
    ).toEqual([
      { id: 'run-gate-old-owner', status: 'interrupted' },
      { id: 'run-gate-pending-successor', status: 'pending' },
    ])
    expect(
      await first(
        db
          .select({ state: taskExecutionIntents.state })
          .from(taskExecutionIntents)
          .where(eq(taskExecutionIntents.id, continuationRef)),
      ),
    ).toEqual({ state: 'pending' })
  })

  test('wakes each RFC-333 pending gate ref but leaves legacy task gates request-owned', async () => {
    const db = harness.db
    await seedIntent(db, {
      id: 'intent-gate-b',
      taskId: 'task-gate-b',
      kind: 'gate-continuation',
      state: 'pending',
      createdAt: NOW + 2,
    })
    await seedIntent(db, {
      id: 'intent-resume',
      taskId: 'task-resume',
      kind: 'resume',
      state: 'pending',
      createdAt: NOW,
    })
    await seedIntent(db, {
      id: 'intent-gate-claimed',
      taskId: 'task-gate-claimed',
      kind: 'gate-continuation',
      state: 'claimed',
      createdAt: NOW,
    })
    await seedIntent(db, {
      id: 'intent-gate-a',
      taskId: 'task-gate-a',
      kind: 'gate-continuation',
      state: 'pending',
      createdAt: NOW + 1,
    })
    await seedIntent(db, {
      id: 'intent-legacy-task-gate',
      taskId: 'task-legacy-task-gate',
      kind: 'gate-continuation',
      state: 'pending',
      createdAt: NOW,
      payloadJson: '{"event":"resume","v":1}',
    })
    const { taskExecutionIntents } = tablesOf(db)
    const before = await db.select().from(taskExecutionIntents)
    const calls: PendingHumanGateContinuation[] = []

    const failures: Array<PendingHumanGateContinuation & { error: unknown }> = []
    const rounds = recordRounds()
    const worker = createHumanGateContinuationWorkerDefinition({
      listPending: () =>
        new DrizzleTaskExecutionIntentPersistence(db).listPendingGateContinuations(),
      onError: (failure) => failures.push(failure),
      rounds,
      drive: async (continuation) => {
        calls.push(continuation)
        if (continuation.continuationRef === 'intent-gate-b') {
          throw new Error('wake-b-failed')
        }
      },
    })

    await runOneCycle(worker.definition)
    expect(calls).toEqual([
      { taskId: 'task-gate-a', continuationRef: 'intent-gate-a' },
      { taskId: 'task-gate-b', continuationRef: 'intent-gate-b' },
    ])
    expect(failures).toEqual([
      {
        taskId: 'task-gate-b',
        continuationRef: 'intent-gate-b',
        error: new Error('wake-b-failed'),
      },
    ])
    // RFC-747: the round ends all the same; only the task that could not go on is named.
    expect(rounds.reports).toEqual(['task-gate-b failed: wake-b-failed', 'ended'])
    expect(await db.select().from(taskExecutionIntents)).toEqual(before)
  })
})

// RFC-707 AC-02. Three committed decisions in one database have the same intent
// kind. Recovery must preserve the review and retire the two request-owned wakes.
afterEach(() => __resetRecoveryCountersForTest())

function owner(id: string) {
  const actor = buildActor({
    source: 'session',
    user: { id, username: id, displayName: id, role: 'user', status: 'active' },
  })
  return { ...actor, userId: id } as unknown as DirectAuthenticatedAuthority
}

const pending =
  "SELECT i.id FROM task_execution_intents i JOIN tasks t ON t.id = i.task_id WHERE i.kind = 'gate-continuation' AND i.state = 'pending' AND t.status = 'pending'"

async function handoff(db: PersistenceDb, readCommitted: () => Promise<string[]>) {
  const operations = recovery(db)
  const { taskExecutionIntents } = tablesOf(db)
  const intents = () => db.select().from(taskExecutionIntents)
  const task = async (id: string) => (await readTaskFixtures(db, { id }))[0]!
  await seedRoomGoldenWorld(db)
  const review = await seedReviewRound(db)
  try {
    const gate = 'task-gate',
      graph = 'task-dw',
      orphan = 'task-plain'
    const committed = await createReviewDecisionCommand(
      withO2Closure({ db, appHome: review.appHome }),
    ).submit({
      actor: owner(REVIEW_OWNER),
      authorRole: 'owner',
      nodeRunId: review.reviewRunId,
      decision: 'approved',
      expectedReviewIteration: 0,
    })
    expect(committed.taskId).toBe(review.taskId)
    const wakes: { taskId: string; intentId: string }[] = []
    const room = composeTestWorkgroupTaskRoom(db, {
      continuation: {
        async driveAfterCommit(command) {
          wakes.push(command)
        },
      },
    })
    const actor = owner(ROOM_GOLDEN_USERS.owner)
    const submission = { kind: 'json-body' as const, body: JSON.stringify({ decision: 'approve' }) }
    expect(
      await room.commands.confirmGate(
        actor,
        { taskId: gate, submission },
        testTaskCommandContext(),
      ),
    ).toMatchObject({
      decision: 'approve',
    })
    expect(
      await room.commands.confirmDynamicWorkflow(
        actor,
        { taskId: graph, submission },
        testTaskCommandContext(),
      ),
    ).toMatchObject({ decision: 'approve' })
    expect(wakes.map((w) => w.taskId).sort()).toEqual([gate, graph].sort())
    const before = await intents()
    const human = before.find((row) => row.taskId === review.taskId)!
    expect(human).toMatchObject({
      kind: 'gate-continuation',
      state: 'pending',
      expectedTaskRevision: committed.receipt.taskRevision,
    })
    expect(JSON.parse(human.payloadJson)).toMatchObject({
      operationId: committed.receipt.operationId,
      gate: committed.receipt.gate,
    })
    const refs = [human.id, ...wakes.map((w) => w.intentId)].sort()
    expect(await readCommitted()).toEqual(refs)
    expect((await task(orphan)).status).toBe('running')
    expect(before.some((row) => row.taskId === orphan)).toBe(false)
    const snapshot = (await task(graph)).workflowSnapshot
    expect(JSON.parse(snapshot).nodes.map((node: { id: string }) => node.id)).toEqual(['p1'])
    expect((await loadWorkgroupTaskState(db, gate)).gateStatus).toBe('approved')
    const graphState = (await loadWorkgroupTaskState(db, graph)).dwState
    expect(graphState).toMatchObject({
      phase: 'executing',
      generatedDef: { nodes: [{ id: 'p1' }] },
    })
    const workerStore = new DrizzleTaskExecutionIntentPersistence(db)
    const expected = [{ taskId: review.taskId, continuationRef: human.id }]
    expect(await workerStore.listPendingGateContinuations()).toEqual(expected)
    await reapOrphanRuns(operations)
    const after = await intents()
    expect(after.find((row) => row.id === human.id)).toEqual(human)
    expect((await task(review.taskId)).status).toBe('pending')
    for (const { taskId, intentId } of wakes) {
      expect(after.find((row) => row.id === intentId)).toMatchObject({
        taskId,
        state: 'failed',
        failureCode: 'daemon-restart',
      })
    }
    const targets = [gate, graph, orphan]
    for (const id of targets)
      expect(await task(id)).toMatchObject({
        status: 'interrupted',
        errorSummary: 'daemon-restart',
      })
    const resumed: string[] = []
    const result = await autoResumeInterruptedTasks({
      operations,
      taskIds: [...targets, review.taskId],
      breaker: { maxPerWindow: 2, windowMs: 1000 },
      async resume(id) {
        resumed.push(id)
      },
    })
    expect(resumed.sort()).toEqual([...targets].sort())
    expect(result.resumed.sort()).toEqual([...targets].sort())
    const driven: PendingHumanGateContinuation[] = []
    const worker = createHumanGateContinuationWorkerDefinition({
      listPending: () => workerStore.listPendingGateContinuations(),
      rounds: uncheckedRounds(),
      async drive(command) {
        driven.push(command)
      },
    })
    await runOneCycle(worker.definition)
    expect(driven).toEqual(expected)
    expect((await task(graph)).workflowSnapshot).toBe(snapshot)
    expect((await loadWorkgroupTaskState(db, graph)).dwState).toEqual(graphState)
    expect((await loadWorkgroupTaskState(db, gate)).gateStatus).toBe('approved')
    for (const id of [
      review.reviewRunId,
      review.agentRunId,
      'run-task-gate-lead-1',
      'run-task-gate-lead-2',
      'run-task-gate-holder-1',
      'run-task-gate-holder-2',
      'run-task-dw-holder',
    ]) {
      expect((await readNodeRunFixtures(db, { id }))[0]?.status).toBe('done')
    }
  } finally {
    review.cleanup()
  }
}

async function admittedRoom(db: PersistenceDb) {
  await seedRoomGoldenWorld(db)
  const refs: RoomWakeRef[] = []
  const room = composeTestWorkgroupTaskRoom(db, {
    continuation: {
      async driveAfterCommit(ref) {
        refs.push(ref)
      },
    },
  })
  const actor = owner(ROOM_GOLDEN_USERS.owner)
  const taskId = 'task-gate'
  await room.commands.confirmGate(
    actor,
    {
      taskId,
      submission: { kind: 'json-body', body: JSON.stringify({ decision: 'approve' }) },
    },
    testTaskCommandContext(),
  )
  expect(refs).toHaveLength(1)
  const ref = refs[0]!
  const { taskExecutionIntents } = tablesOf(db)
  const read = async () =>
    first(db.select().from(taskExecutionIntents).where(eq(taskExecutionIntents.id, ref.intentId)))
  const task = async () => (await readTaskFixtures(db, { id: taskId }))[0]!
  return { room, actor, ref, refs, read, task }
}

// Use a single persisted row for driver-level variations. The full admission
// and user recovery test uses the actual room transaction.
async function pendingRoom(db: PersistenceDb): Promise<RoomWakeRef> {
  const ref = { taskId: 'room-task', intentId: 'room-intent' }
  await seedIntent(db, {
    taskId: ref.taskId,
    id: ref.intentId,
    kind: 'gate-continuation',
    state: 'pending',
    source: 'rest',
    payloadJson: JSON.stringify({ v: 1, event: 'resume' }),
    createdAt: NOW,
  })
  return ref
}

describeEachProvider('RFC-708 online room handoff', (harness) => {
  test('an unclaimed wake has a grace period, three retries and one recoverable interruption', async () => {
    const { db } = harness
    const { room, actor, ref, refs, read, task } = await admittedRoom(db)
    const { roomWake, intents } = recoveryPersistence(db)
    expect(await roomWake.isPending(ref)).toBe(true)
    expect(await intents.listPendingGateContinuations()).toEqual([])
    const calls: PendingHumanGateContinuation[] = []
    // RFC-747: what a round says about the tasks it could not carry on, and which ones it left for later.
    const failed: string[] = []
    const taskFailed = (id: string, error: unknown) => {
      expect(id).toBe(ref.taskId)
      failed.push(error instanceof Error ? error.message : String(error))
    }
    let now = 0
    const driver = createRoomContinuation({
      now: () => now,
      assertResumable: async () => {},
      canResume: async () => true,
      log: createLogger('rfc708-test'),
      async gateContinuation(item) {
        calls.push(item)
        // A busy driver can also return without claiming.
        if (calls.length % 2 === 1) throw new Error('driver unavailable')
      },
    })
    await driver.driveAfterCommit(ref)
    await driver.driveAfterCommit(ref)
    now = 999
    expect(await driver.reconcile(roomWake, taskFailed)).toEqual({ open: [ref.taskId] })
    expect(calls).toHaveLength(1)
    expect(failed).toEqual([])
    now = 1000
    const unreadable = await driver.reconcile(
      {
        ...roomWake,
        async isPending() {
          throw new Error('read unavailable')
        },
      },
      taskFailed,
    )
    expect(unreadable).toEqual({ open: [] })
    expect(failed.splice(0)).toEqual(['read unavailable'])
    for (let i = 0; i < 3; i++) {
      now += 1000
      await driver.reconcile(roomWake, taskFailed)
      expect(await roomWake.isPending(ref)).toBe(true)
    }
    // Only the second retry threw. The other two found the driver busy and came back without a word: no failure.
    expect(failed.splice(0)).toEqual(['driver unavailable'])
    expect(calls).toEqual(
      Array.from({ length: 4 }, () => ({
        taskId: ref.taskId,
        continuationRef: ref.intentId,
      })),
    )
    now += 1000
    await driver.reconcile(
      {
        ...roomWake,
        async interruptPending() {
          throw new Error('write unavailable')
        },
      },
      taskFailed,
    )
    expect(await roomWake.isPending(ref)).toBe(true)
    expect(failed.splice(0)).toEqual(['write unavailable'])
    now += 1000
    await driver.reconcile(roomWake, taskFailed)
    expect(await task()).toMatchObject({
      status: 'interrupted',
      errorSummary: 'room-wake-exhausted',
    })
    expect(await read()).toMatchObject({
      state: 'failed',
      failureCode: 'room-wake-exhausted',
      claimedAt: null,
    })
    expect((await loadWorkgroupTaskState(db, ref.taskId)).gateStatus).toBe('approved')
    expect(await roomWake.interruptPending(ref)).toBe(false)
    await room.commands.postMessage(
      actor,
      {
        taskId: ref.taskId,
        submission: {
          kind: 'json-body',
          body: JSON.stringify({ body: 'Continue the approved work.' }),
        },
      },
      testTaskCommandContext(),
    )
    expect(refs).toHaveLength(2)
    const successor = refs[1]!
    expect(successor.intentId).not.toBe(ref.intentId)
    expect(await roomWake.isPending(successor)).toBe(true)
    expect(await roomWake.interruptPending(ref)).toBe(false)
    expect(await driver.reconcile(roomWake, taskFailed)).toEqual({ open: [] })
    expect(failed).toEqual([])
    expect(calls).toHaveLength(4)
    expect(await roomWake.isPending(successor)).toBe(true)
  }, 30_000)

  test('a claimed original with a lost acknowledgement never gets a second drive', async () => {
    const { db } = harness
    const ref = await pendingRoom(db)
    const { taskExecutionIntents } = tablesOf(db)
    const read = () =>
      first(db.select().from(taskExecutionIntents).where(eq(taskExecutionIntents.id, ref.intentId)))
    const { ownership, roomWake } = recoveryPersistence(db)
    let now = 0
    let calls = 0
    const driver = createRoomContinuation({
      now: () => now,
      assertResumable: async () => {},
      canResume: async () => true,
      log: createLogger('rfc708-test'),
      async gateContinuation({ continuationRef }) {
        calls++
        await ownership.claimPendingIntent({
          intentId: continuationRef,
          identity: createWorkerIdentity({ ownerId: 'worker', daemonGeneration: 'live' }),
          now: Date.now(),
          leaseMs: 60_000,
        })
        throw new Error('receipt lost after claim')
      },
    })
    await driver.driveAfterCommit(ref)
    expect(await read()).toMatchObject({ state: 'claimed' })
    for (now = 1_000; now <= 6_000; now += 1_000) await driver.reconcile(roomWake, noTaskFails)
    expect(calls).toBe(1)
    expect(await roomWake.isPending(ref)).toBe(false)
    expect((await readTaskFixtures(db, { id: ref.taskId }))[0]?.status).toBe('pending')
    expect(await read()).toMatchObject({ state: 'claimed', failureCode: null })
  })

  test('a session never inherits another room queue, or converts a human decision into a room wake', async () => {
    const { db } = harness
    const ref = await pendingRoom(db)
    // Same source, kind and task status as the room. Only the payload differs.
    const [human] = await pendingPair(db, 'rest')
    const { roomWake, intents } = recoveryPersistence(db)
    const foreign = { taskId: human!.taskId, intentId: ref.intentId }
    const decision = { taskId: human!.taskId, intentId: human!.continuationRef }
    for (const wrong of [foreign, decision]) {
      expect(await roomWake.isPending(wrong)).toBe(false)
      expect(await roomWake.interruptPending(wrong)).toBe(false)
    }
    expect(await intents.listPendingGateContinuations()).toHaveLength(2)
    let now = 0
    const application = () => {
      const calls: string[] = []
      const driver = createRoomContinuation({
        now: () => now,
        log: createLogger('rfc708-test'),
        assertResumable: async () => {},
        canResume: async () => true,
        async gateContinuation(item) {
          calls.push(item.continuationRef)
        },
      })
      return { calls, driver }
    }
    const a = application(),
      b = application()
    await a.driver.driveAfterCommit(ref)
    now = 1000
    await b.driver.reconcile(roomWake, noTaskFails)
    expect(b.calls).toEqual([])
    await b.driver.driveAfterCommit(ref)
    await a.driver.reconcile(roomWake, noTaskFails)
    expect(a.calls).toEqual([ref.intentId, ref.intentId])
    expect(b.calls).toEqual([ref.intentId])
    expect(await roomWake.isPending(ref)).toBe(true)
  })

  test('provider pause and resume retain the remaining room budget', async () => {
    const { db } = harness
    const ref = await pendingRoom(db)
    const { roomWake } = recoveryPersistence(db)
    let now = 0
    const calls: string[] = []
    const driver = createRoomContinuation({
      now: () => now,
      assertResumable: async () => {},
      canResume: async () => true,
      log: createLogger('rfc708-pause'),
      async gateContinuation(item) {
        calls.push(item.continuationRef)
      },
    })
    // RFC-737: the round is a job of the daemon; a pause stops this handle, and going on starts another one.
    const firstTick = Promise.withResolvers<void>()
    const fourthTick = Promise.withResolvers<void>()
    let ticks = 0
    const job = createPollingDaemonRuntimeHandleFactory({
      id: 'workgroup-room-continuation',
      intervalMs: 5,
      outcomes: uncheckedOutcomes(),
      finishRoundBeforeStop: true,
      async run() {
        now += 1_000
        await driver.reconcile(roomWake, noTaskFails)
        ticks++
        if (ticks === 1) firstTick.resolve()
        if (ticks === 4) fourthTick.resolve()
      },
      onError(error) {
        firstTick.reject(error)
        fourthTick.reject(error)
      },
    })
    const session = { provider: 'sqlite', generationId: 'rfc708', operationId: 'pause' } as const
    await driver.driveAfterCommit(ref)
    let handle = await job.start(session)
    try {
      await firstTick.promise
      await handle.stop('provider-switch')
      expect(calls).toEqual([ref.intentId, ref.intentId])
      expect(await roomWake.isPending(ref)).toBe(true)
      handle = await job.start(session)
      await fourthTick.promise
      await handle.stop('provider-switch')
      expect(calls).toEqual(Array(4).fill(ref.intentId))
      expect((await readTaskFixtures(db, { id: ref.taskId }))[0]).toMatchObject({
        status: 'interrupted',
        errorSummary: 'room-wake-exhausted',
      })
    } finally {
      await handle.stop('provider-switch')
    }
  }, 20_000)
})

const ordered = (items: readonly PendingHumanGateContinuation[]) =>
  [...items].sort((a, b) => a.taskId.localeCompare(b.taskId))

async function pendingPair(db: PersistenceDb, source: 'rest' | 'internal' = 'internal') {
  const requests = ['a', 'b'].map((id) => ({
    taskId: 'pending-task-' + id,
    continuationRef: 'original-intent-' + id,
  }))
  for (const { taskId, continuationRef } of requests) {
    await seedIntent(db, {
      id: continuationRef,
      taskId,
      source,
      kind: 'gate-continuation',
      state: 'pending',
      createdAt: NOW,
      payloadJson: JSON.stringify({
        v: 1,
        gate: { kind: 'review', ref: 'review:' + taskId },
        operationId: 'decision-' + taskId,
        expectedNodeProjection: humanGateNodeProjectionFence([]),
        continuationLineage: { sourceNodeRunIds: [], rerunNodeRunIds: [] },
      }),
    })
  }
  return requests
}

async function bootAndScan(db: PersistenceDb) {
  const operations = recovery(db)
  await reapOrphanRuns(operations)
  const ordinary: string[] = []
  const result = await autoResumeInterruptedTasks({
    operations,
    breaker: { maxPerWindow: 2, windowMs: 1000 },
    async resume(id) {
      ordinary.push(id)
    },
  })
  expect({ ordinary, result }).toEqual({ ordinary: [], result: { resumed: [], skipped: [] } })
}

describeEachProvider('RFC-707 AC-02 continuation owners', (harness) => {
  test('AC-02 two pending human gates keep their original owners across one boot', async () => {
    const { db } = harness
    const expected = await pendingPair(db)
    const store = new DrizzleTaskExecutionIntentPersistence(db)
    expect(ordered(await store.listPendingGateContinuations())).toEqual(expected)
    await bootAndScan(db)
    for (const { taskId } of expected) {
      expect((await readTaskFixtures(db, { id: taskId }))[0]?.status).toBe('pending')
    }
    const driven: PendingHumanGateContinuation[] = []
    const worker = createHumanGateContinuationWorkerDefinition({
      listPending: () => store.listPendingGateContinuations(),
      rounds: uncheckedRounds(),
      async drive(item) {
        driven.push(item)
      },
    })
    await runOneCycle(worker.definition)
    expect(ordered(driven)).toEqual(expected)
  })

  test('T11 only the unclaimed gate survives a partial failure and the next boot', async () => {
    const { db } = harness
    const expected = await pendingPair(db)
    const calls: PendingHumanGateContinuation[] = []
    const effects: string[] = []
    const unavailable = new Error('first wake unavailable')
    const failed: PendingHumanGateContinuation[] = []
    // The first wake fails before claiming. The sibling really claims and settles.
    // Rebuild the worker and persistence on the same database across the boot.
    const cycle = async (generation: string) => {
      const persistence = recoveryPersistence(db)
      const { intents, ownership, runtimeLifecycle } = persistence
      const worker = createHumanGateContinuationWorkerDefinition({
        listPending: () => intents.listPendingGateContinuations(),
        rounds: uncheckedRounds(),
        onError({ taskId, continuationRef, error }) {
          // Any other error stays with its row, and the comparison below shows it.
          failed.push({ taskId, continuationRef, ...(error === unavailable ? {} : { error }) })
        },
        async drive(item) {
          calls.push(item)
          if (calls.length === 1) throw unavailable
          const { taskId, continuationRef: intentId } = item
          const now = Date.now()
          const { token } = await ownership.claimPendingIntent({
            intentId,
            identity: createWorkerIdentity({ ownerId: taskId, daemonGeneration: generation }),
            now,
            leaseMs: 60_000,
          })
          const executionContext = createTaskExecutionContext({ token, intentId, persistence })
          for (const [from, to] of [
            ['pending', 'running'],
            ['running', 'done'],
          ] as const) {
            const changed = await runtimeLifecycle.trySet({
              taskId,
              to,
              allowedFrom: [from],
              executionContext,
              now,
              reason: 'rfc707-test-drive',
            })
            if (!changed) throw new Error('could not advance ' + taskId)
          }
          effects.push(intentId)
          const owner = await ownership.read(taskId)
          if (owner?.epoch !== token.epoch) throw new Error('lost drive for ' + taskId)
          await ownership.releaseAfterStop({
            token,
            intentId,
            proof: createVerifiedStopProof({
              taskId,
              ownerRevision: owner.revision,
              epoch: token.epoch,
              evidenceDigest: 'test-drive-stopped-' + intentId,
              verifiedAt: now,
            }),
            now,
          })
        },
      })
      await runOneCycle(worker.definition)
    }
    await cycle('before')
    expect(ordered(calls)).toEqual(expected)
    const [missed, settled] = calls as [PendingHumanGateContinuation, PendingHumanGateContinuation]
    expect(failed).toEqual([missed])
    expect(effects).toEqual([settled.continuationRef])
    const store = new DrizzleTaskExecutionIntentPersistence(db)
    expect(await store.listPendingGateContinuations()).toEqual([missed])
    await bootAndScan(db)
    expect(await store.listPendingGateContinuations()).toEqual([missed])
    await cycle('after')
    expect(calls).toEqual([missed, settled, missed])
    expect(failed).toEqual([missed])
    expect(effects).toEqual([settled.continuationRef, missed.continuationRef])
    expect(await store.listPendingGateContinuations()).toEqual([])
    const { taskExecutionIntents } = tablesOf(db)
    const rows = await db.select().from(taskExecutionIntents)
    expect(rows).toHaveLength(2)
    for (const { taskId, continuationRef } of expected) {
      expect(rows.find((i) => i.id === continuationRef)).toMatchObject({
        taskId,
        state: 'completed',
      })
      expect((await readTaskFixtures(db, { id: taskId }))[0]?.status).toBe('done')
    }
  })

  test('a committed review, a room, a graph and a plain orphan survive one shared boot', async () => {
    const binding = harness.applicationBinding
    if (binding.provider === 'postgresql') {
      // A different pool cannot see uncommitted decisions in the application pool.
      const reader = await binding.runtime.providerPool('migration').reserve()
      try {
        await handoff(harness.db, async () =>
          [...(await reader.unsafe(pending))].map((row) => String(row.id)).sort(),
        )
      } finally {
        reader.release()
      }
    } else {
      // A file gives the observer a genuinely separate connection, unlike :memory:.
      const dir = mkdtempSync(join(tmpdir(), 'aw-707-handoff-'))
      const filename = join(dir, 'handoff.sqlite')
      try {
        const writer = await createTestDb({ provider: 'sqlite', filename })
        try {
          const reader = openReadonlySqliteDatabase(filename)
          try {
            await handoff(writer.db, async () =>
              reader
                .query<{ id: string }, []>(pending)
                .all()
                .map((row) => row.id)
                .sort(),
            )
          } finally {
            reader.close()
          }
        } finally {
          await writer.close()
        }
      } finally {
        rmSync(dir, { recursive: true, force: true })
      }
    }
  }, 30000)
})
