// A round that fails must not end a background loop.
//
// Why this file exists: until 2026-12-23 an error outside a single delivery ended the loop — the database was gone for a
// moment while the dispatcher claimed its next delivery, or while the continuation worker listed what waits. One log line
// said so. The daemon went on serving, and until it was started again no committed event was delivered and no answered
// question went on. Every other loop of the backend already outlived such a round. Two smaller things of the same loops: a
// recovery of gate artifacts that failed kept every continuation waiting, and nothing said that it had failed.
import { recordRounds, uncheckedOutcomes } from './helpers/jobOutcomes'
import { expect, setDefaultTimeout, test } from 'bun:test'
import { eq } from 'drizzle-orm'
import { ulid } from 'ulid'
import { createHumanGateContinuationWorkerDefinition } from '@/modules/collaboration/application/humanGateContinuationWorker'
import { appendTaskLifecycleTransitionCommittedEvent } from '@/modules/task-execution/infrastructure/taskLifecycleCommittedEvents'
import { jobOutcomeReporter } from '@/platform/background/jobOutcomes'
import { startManagedWorkerDefinition } from '@/platform/events/committed/workerDefinitions'
import { databaseSessionFor } from '@/platform/persistence/databaseTransaction'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { startWorkerLife } from './helpers/committedEventWorkerLife'
import { describeEachProvider } from './helpers/eachProvider'
import { dropAbortTrigger, installAbortTrigger } from './helpers/faultTrigger'
import { withLogLines } from './helpers/logLines'
import { taskFixture } from './helpers/model'

setDefaultTimeout(60_000)

const FAULT = {
  name: 'aw_delivery_claim_fault',
  table: 'committed_event_deliveries',
  event: 'update',
  error: 'deliveries cannot be claimed',
} as const

async function until(what: string, condition: () => Promise<boolean> | boolean): Promise<void> {
  const deadline = Date.now() + 10_000
  while (!(await condition())) {
    if (Date.now() > deadline) throw new Error(`timed out: ${what}`)
    await Bun.sleep(5)
  }
}

describeEachProvider('the event dispatcher', (harness) => {
  test('delivers what waited while the database refused the claims', async () => {
    const { db } = harness
    const taskId = ulid()
    await taskFixture(db, {
      id: taskId,
      name: 'finished',
      workflowId: 'wf',
      workflowSnapshot: '{"$schema_version":2,"inputs":[],"nodes":[],"edges":[]}',
      repoPath: '/repo',
      worktreePath: '',
      baseBranch: 'main',
      branch: `agent-workflow/${taskId}`,
      status: 'done',
      inputs: '{}',
      startedAt: 1,
      executionLineageId: taskId,
    })
    await databaseSessionFor(db).transaction(
      async (tx) =>
        await appendTaskLifecycleTransitionCommittedEvent(tx, {
          taskId,
          lifecycleRevision: 1,
          previousStatus: 'running',
          status: 'done',
          errorSummary: null,
          occurredAt: 1,
        }),
    )
    const { committedEventDeliveries, committedEvents } = tablesOf(db)
    const states = async () =>
      (
        await db
          .select({ state: committedEventDeliveries.state })
          .from(committedEventDeliveries)
          .innerJoin(committedEvents, eq(committedEvents.id, committedEventDeliveries.eventId))
          .where(eq(committedEvents.aggregateId, taskId))
      ).map(({ state }) => state)

    await installAbortTrigger(harness, FAULT)
    // RFC-747: what the daemon counts for this job, on both engines in the database's own words.
    const counted = uncheckedOutcomes<string>()
    const { lines } = await withLogLines('committed event round failed', async () => {
      const life = startWorkerLife(db, {
        generation: 'loop',
        maxAttempts: 2,
        rounds: jobOutcomeReporter(counted, 'committed-event-dispatcher'),
      })
      try {
        await until('the loop goes on after a failed round', () => life.cycles() > 2)
        expect(counted.failing()).toMatchObject([
          { job: 'committed-event-dispatcher', reason: { message: FAULT.error } },
        ])
        expect(counted.failing()[0]!.failures).toBeGreaterThanOrEqual(2)
        expect(new Set(await states())).toEqual(new Set(['pending']))
        await dropAbortTrigger(harness, FAULT)
        await until('everything is delivered', async () =>
          (await states()).every((state) => state === 'accepted'),
        )
        expect(life.closed).toEqual(['task-done'])
        await until('the job no longer counts as failing', () => counted.failing().length === 0)
      } finally {
        await dropAbortTrigger(harness, FAULT)
        await life.stop()
      }
    })
    // The database's own reason, one line for every failed round.
    expect(lines.length).toBeGreaterThanOrEqual(2)
    expect(new Set(lines.map((line) => line['errorSummary']))).toEqual(new Set([FAULT.error]))
  })
})

const WAITING = { taskId: 'task', continuationRef: 'intent' }

test('the continuation worker goes on after a list that failed', async () => {
  let lists = 0
  const driven: unknown[] = []
  const rounds = recordRounds()
  const { lines } = await withLogLines('human-gate continuation round failed', async () => {
    const worker = createHumanGateContinuationWorkerDefinition({
      async listPending() {
        lists += 1
        if (lists === 1) throw new Error('connection reset')
        return driven.length === 0 ? [WAITING] : []
      },
      drive: async (continuation) => void driven.push(continuation),
      rounds,
      reconcileMs: 5,
    })
    const running = startManagedWorkerDefinition(worker.definition, 'loop')
    await until('the waiting task goes on', () => driven.length > 0)
    await running.stop()
  })
  expect(driven).toEqual([WAITING])
  expect(lines).toMatchObject([{ errorSummary: 'connection reset' }])
  // RFC-747: the job says it too, and that the next round went through.
  expect(rounds.reports.slice(0, 2)).toEqual(['failed: connection reset', 'ended'])
})

test('a failed recovery of gate artifacts is logged, keeps its pace, and keeps nobody waiting', async () => {
  let now = 0
  let recoveries = 0
  let driven = 0
  const rounds = recordRounds()
  const { lines } = await withLogLines('human-gate artifact recovery failed', async () => {
    const worker = createHumanGateContinuationWorkerDefinition({
      now: () => now,
      artifacts: {
        async runOnce() {
          recoveries += 1
          if (recoveries === 1) throw new Error('the lease is gone')
          const failed = recoveries === 2 ? ['operation-1: object not found'] : []
          return {
            claimed: 1,
            retained: 0,
            finalized: 0,
            cleaned: 0,
            failed: failed.length,
            errors: failed,
          }
        },
      },
      listPending: async () => [WAITING],
      drive: async () => void (driven += 1),
      rounds,
      reconcileMs: 5,
    })
    const running = startManagedWorkerDefinition(worker.definition, 'loop')
    await until('rounds go on after the first recovery failed', () => driven > 2)
    expect(recoveries).toBe(1)
    for (const next of [2, 3]) {
      now += 60_000
      await until(`recovery ${next}`, () => recoveries === next)
    }
    await running.stop()
  })
  expect(lines.map((line) => line['errors'])).toEqual([
    ['the lease is gone'],
    ['operation-1: object not found'],
  ])
  // RFC-747: it repairs what an interruption left behind and holds nobody up, so the job itself has not failed.
  expect(new Set(rounds.reports)).toEqual(new Set(['ended']))
})
