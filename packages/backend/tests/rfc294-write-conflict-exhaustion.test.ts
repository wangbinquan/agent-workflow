// RFC-294 AC-16 (plan §7.1, row "rollback and replay", the clause "every attempt failed") — a business entry whose
// transaction keeps losing to other writers until its retries run out.
//
// Why this file exists: the 2026-12-22 review of RFC-294 (F58) found retry exhaustion covered only for the session
// primitive and on fake runners. Nothing showed a business entry leaving no committed result and no queued notification.
//
// Every attempt is refused at the entry's *last* write, so everything it does was done and rolled back each time. How
// often an entry tries inside one request is the engine's and the entry's own contract, and is locked here:
//   cancel           `serializable`: 3 attempts on SQLite, 10 on PostgreSQL.
//   review decision  an ordinary transaction: 3 attempts on SQLite; PostgreSQL has no session-level retry, so one per
//                    request, however often the caller repeats it.
// When the conflict is gone, the same request must end like one that never met it. The caller gets no reason, so the
// command's log line must name it (AC-17): on PostgreSQL it said `errorCode=Error` until 2026-12-22.
import { expect, setDefaultTimeout, test } from 'bun:test'
import { insertOne } from '@/platform/persistence/singleInsert'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { comparableRows, comparableValue, databaseRows } from './helpers/comparableWorlds'
import { describeEachProvider, type ProviderDatabaseHarness } from './helpers/eachProvider'
import { withLogLines } from './helpers/logLines'
import { nodeRunFixture, readTaskFixtures, taskFixture } from './helpers/model'
import { openReviewDecisionWorld, type ReviewDecisionWorld } from './helpers/reviewDecisionWorld'
import { refuseWrite } from './helpers/transactionFaults'

// A case takes seconds on PostgreSQL, and the push gate runs a file with Bun's default of five per test.
setDefaultTimeout(120_000)

/** The deliveries of the entry's events: its rows, its receipt and its events are all written by then. */
const LAST_WRITE = { table: 'committed_event_deliveries', verb: 'insert' } as const
const INTERNAL_ERROR = {
  status: 500,
  body: { ok: false, code: 'internal-error', message: 'internal server error' },
}

/** What a cancel has to close besides the review gate: a claimed driver, a pending continuation, a running child task. */
async function addRunningWork(harness: ProviderDatabaseHarness, world: ReviewDecisionWorld) {
  const { taskId } = world.round
  const { taskExecutionOwners, taskExecutionIntents } = tablesOf(harness.db)
  await insertOne(harness.db, taskExecutionOwners, {
    taskId,
    ownerId: 'driver-1',
    daemonGeneration: 'generation-1',
    epoch: 1,
    state: 'claimed',
    leaseUntil: Date.now() + 600_000,
    revision: 1,
    lastHeartbeatAt: 1,
    updatedAt: 1,
  })
  await insertOne(harness.db, taskExecutionIntents, {
    id: `intent-${taskId}`,
    taskId,
    kind: 'resume',
    state: 'pending',
    source: 'internal',
    requestHash: 'hash-1',
    payloadJson: '{}',
    executionLineageId: taskId,
    continuationSlotKey: 'task-root',
    slotPathJson: '[]',
    operationGeneration: 1,
    expectedTaskRevision: 0,
    createdAt: 1,
    updatedAt: 1,
  })
  const [parent] = await readTaskFixtures(harness.db, { id: taskId })
  const childId = `child-of-${taskId}`
  await taskFixture(harness.db, {
    id: childId,
    name: 'child',
    workflowId: parent!.workflowId,
    workflowSnapshot: '{"$schema_version":2,"inputs":[],"nodes":[],"edges":[]}',
    repoPath: '/repo',
    worktreePath: '',
    baseBranch: 'main',
    branch: `agent-workflow/${childId}`,
    status: 'running',
    inputs: '{}',
    startedAt: 1,
    ownerUserId: 'u1',
    executionLineageId: childId,
    parentTaskId: taskId,
  })
  await nodeRunFixture(harness.db, {
    id: `run-of-${childId}`,
    taskId: childId,
    nodeId: 'work',
    status: 'running',
    retryIndex: 0,
    iteration: 0,
    startedAt: 1,
  })
}

const ENTRIES = {
  'canceling a task': {
    prepare: addRunningWork,
    act: (world: ReviewDecisionWorld) => world.cancel(),
    attempts: { sqlite: 3, postgresql: 10 },
    logs: 'task.cancel',
  },
  'deciding a review': {
    prepare: async () => {},
    act: (world: ReviewDecisionWorld) =>
      world.decide(
        {
          decision: 'iterated',
          comments: [{ commentText: 'tighten this', anchorRequest: { quote: 'body' } }],
        },
        'decide-once',
      ),
    attempts: { sqlite: 3, postgresql: 1 },
    logs: null,
  },
} as const

describeEachProvider(
  'RFC-294 AC-16: a business entry that keeps losing its write race',
  (harness) => {
    for (const [name, entry] of Object.entries(ENTRIES))
      test(`${name}: when every attempt fails, nothing is committed and nothing is announced`, async () => {
        const control = await openReviewDecisionWorld(harness.database(1))
        const world = await openReviewDecisionWorld(harness)
        await entry.prepare(harness.database(1), control)
        await entry.prepare(harness, world)
        const conflict = await refuseWrite(harness, LAST_WRITE, 1_000)
        const provider = harness.capabilities.provider
        const attempts = entry.attempts[provider]
        const before = await databaseRows(harness)
        try {
          for (const request of [1, 2]) {
            const { result, lines } = await withLogLines('task command', () => entry.act(world))
            expect(result).toEqual(INTERNAL_ERROR)
            const errorCode = { sqlite: 'SQLITE_BUSY', postgresql: '40001' }[provider]
            expect(lines).toMatchObject(
              entry.logs === null ? [] : [{ command: entry.logs, outcome: 'failed', errorCode }],
            )
            // Every attempt of the request got as far as the last write, and there were no more of them.
            expect(await conflict.refusals()).toBe(request * attempts)
            expect(await databaseRows(harness)).toEqual(before)
            // Nothing was queued either: no frame, no fact signal — also not a moment later.
            await Bun.sleep(20)
            expect(world.frames).toEqual([])
            expect(world.signals).toEqual([])
          }
        } finally {
          await conflict.end()
        }
        try {
          const undisturbed = await entry.act(control)
          expect(undisturbed.status).toBe(200)
          expect(comparableValue(await entry.act(world))).toEqual(comparableValue(undisturbed))
          expect(comparableRows(await databaseRows(harness))).toEqual(
            comparableRows(await databaseRows(harness.database(1))),
          )
          expect(comparableValue(world.frames)).toEqual(comparableValue(control.frames))
          expect(world.frames.length).toBeGreaterThan(0)
          expect(comparableValue(world.signals)).toEqual(comparableValue(control.signals))
          expect(world.signals.length).toBeGreaterThan(0)
        } finally {
          await world.close()
          await control.close()
        }
      })
  },
  { databaseCount: 2 },
)
