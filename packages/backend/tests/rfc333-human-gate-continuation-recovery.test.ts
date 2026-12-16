import { openReadonlySqliteDatabase } from '@/platform/persistence/sqlite/readonlySqliteDatabase'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { __resetRecoveryCountersForTest } from '@/platform/health/recoveryCounters'
import { createReviewDecisionCommand } from '@/modules/collaboration/infrastructure/reviewDecisionCommand'
import { autoResumeInterruptedTasks } from '@/modules/task-execution/application/recovery/autoResume'
import type { DirectAuthenticatedAuthority } from '@/modules/identity-access/public/participants'
import { buildActor } from './helpers/auth/actor'
import { createTestDb } from './helpers/testDatabase'
import { REVIEW_OWNER, seedReviewRound } from './helpers/reviewDecisionFixture'
import { ROOM_GOLDEN_USERS, seedRoomGoldenWorld } from './helpers/workgroupTaskRoomGoldens'
import { composeTestWorkgroupTaskRoom } from './helpers/workgroupTaskRoom'
import { loadWorkgroupTaskState } from './helpers/legacyWorkgroupState'
import { recovery } from './helpers/recoveryAdministration'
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
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { afterEach, expect, test } from 'bun:test'
import { eq } from 'drizzle-orm'

import { DrizzleTaskExecutionIntentPersistence } from '@/modules/task-execution/infrastructure/taskExecutionIntentPersistence'
import { reapOrphanRuns } from '@/modules/task-execution/infrastructure/local/orphanRunReap'
import { createTaskExecutionPersistence } from '../src/modules/task-execution/composition/taskExecutionPersistence'
import { createFileWorkspacePresenceQueries } from '@/modules/source-control/composition/workspacePresence'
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
    source: 'internal',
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
          workspacePresence: createFileWorkspacePresenceQueries(),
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
          workspacePresence: createFileWorkspacePresenceQueries(),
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
    const worker = createHumanGateContinuationWorkerDefinition({
      listPending: () =>
        new DrizzleTaskExecutionIntentPersistence(db).listPendingGateContinuations(),
      onError: (failure) => failures.push(failure),
      drive: async (continuation) => {
        calls.push(continuation)
        if (continuation.continuationRef === 'intent-gate-b') {
          throw new Error('wake-b-failed')
        }
      },
    })

    const result = await worker.runCycle()
    expect(calls).toEqual([
      { taskId: 'task-gate-a', continuationRef: 'intent-gate-a' },
      { taskId: 'task-gate-b', continuationRef: 'intent-gate-b' },
    ])
    expect(result).toEqual({ attempted: 2, completed: 1, failed: 1 })
    expect(failures).toEqual([
      {
        taskId: 'task-gate-b',
        continuationRef: 'intent-gate-b',
        error: new Error('wake-b-failed'),
      },
    ])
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
    expect(await room.commands.confirmGate(actor, { taskId: gate, submission })).toMatchObject({
      decision: 'approve',
    })
    expect(
      await room.commands.confirmDynamicWorkflow(actor, { taskId: graph, submission }),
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
      async drive(command) {
        driven.push(command)
      },
    })
    expect(await worker.runCycle()).toEqual({ attempted: 1, completed: 1, failed: 0 })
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

describeEachProvider('RFC-707 AC-02 continuation owners', (harness) => {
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
