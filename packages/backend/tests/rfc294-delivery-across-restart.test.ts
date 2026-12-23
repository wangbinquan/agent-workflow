// RFC-294 AC-17 (plan §7.1, rows "interrupted after the commit" and "dead letters and recovery") — a durable delivery
// across a process restart.
//
// Why this file exists: the suites stop at one process. They show that failures reach `dead-letter`, that a retry is a
// compare-and-swap (the second retry sent after the first one returned) and that an expired claim can be claimed again.
// The 2026-12-22 review of RFC-294 (F58) found no test that a restart leaves a dead letter dead; while mapping the row,
// these had none either: the next delivery of the same sequence does not pass a dead one, two retries at the same moment
// have one winner, and a consumer whose process died after its effect and before its acknowledgement is delivered again
// without a second effect.
//
// The deliveries are real ones: a user cancels a task that waits for an answer (`POST /api/tasks/:id/cancel`), and the
// durable consumer under test closes the task's human gates. The first worker life is a process of its own
// (`helpers/committedEventWorkerLife.ts`) and is killed; the test process then starts the second life on the database.
// The dead letter is also traced back (row "physical recovery and diagnosis"). It keeps the database's own reason: on
// PostgreSQL it kept the failed statement, and no reason, until 2026-12-22. Every failed attempt leaves a log line that
// names the instance, which the row forgets, and the ids of the command behind the event; the event carries the same ids.
// Its two counters tell attempts from deliveries asked for again.
import { expect, setDefaultTimeout, test } from 'bun:test'
import { and, asc, eq } from 'drizzle-orm'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ulid } from 'ulid'
import { appendTaskLifecycleTransitionCommittedEvent } from '@/modules/task-execution/infrastructure/taskLifecycleCommittedEvents'
import { databaseSessionFor } from '@/platform/persistence/databaseTransaction'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { tablesOf } from '@/platform/persistence/sessionTables'
import {
  openSharedDatabase,
  spawnWorkerLife,
  startWorkerLife,
  type FirstLife,
  type SharedDatabase,
} from './helpers/committedEventWorkerLife'
import { describeEachProvider, type ProviderHarness } from './helpers/eachProvider'
import { dropAbortTrigger, installAbortTrigger } from './helpers/faultTrigger'
import { withLogLines } from './helpers/logLines'
import { clarifyRoundFixture, nodeRunFixture, taskFixture, workflowFixture } from './helpers/model'
import { createProviderHttpApplicationFromBinding } from './helpers/providerHttpApplication'

// A case takes seconds on PostgreSQL, and the push gate runs a file with Bun's default of five per test.
setDefaultTimeout(120_000)

const CONSUMER = 'task-terminal-gate-close'
const MAX_ATTEMPTS = 2
const HOUR = 3_600_000
const HEADERS = { Authorization: 'Bearer tok', 'content-type': 'application/json' }
const FAULT = {
  name: 'aw_gate_close_fault',
  table: 'clarify_rounds',
  event: 'update',
  error: 'clarify_rounds cannot be written',
} as const

/** A task that waits for the answer to one clarify round. */
async function seedWaitingTask(db: PersistenceDb) {
  const { users } = tablesOf(db)
  const [taskId, workflowId, askingRun, parkedRun, roundId] = Array.from({ length: 5 }, () =>
    ulid(),
  ) as [string, string, string, string, string]
  await db
    .insert(users)
    .values({ id: 'u1', username: 'u1', displayName: 'u1', createdAt: 1, updatedAt: 1 })
  const snapshot = '{"$schema_version":2,"inputs":[],"nodes":[],"edges":[]}'
  await workflowFixture(db, {
    id: workflowId,
    name: 'wf',
    description: '',
    definition: snapshot,
    version: 1,
    schemaVersion: 2,
  })
  await taskFixture(db, {
    id: taskId,
    name: 'waiting',
    workflowId,
    workflowSnapshot: snapshot,
    repoPath: '/repo',
    worktreePath: '',
    baseBranch: 'main',
    branch: `agent-workflow/${taskId}`,
    status: 'awaiting_human',
    inputs: '{}',
    startedAt: 1,
    ownerUserId: 'u1',
    executionLineageId: taskId,
  })
  const run = { taskId, retryIndex: 0, iteration: 0, startedAt: 1 }
  await nodeRunFixture(db, { ...run, id: askingRun, nodeId: 'ask', status: 'done' })
  await nodeRunFixture(db, { ...run, id: parkedRun, nodeId: 'gate', status: 'awaiting_human' })
  await clarifyRoundFixture(db, {
    id: roundId,
    taskId,
    kind: 'self',
    askingNodeId: 'ask',
    askingNodeRunId: askingRun,
    intermediaryNodeId: 'gate',
    intermediaryNodeRunId: parkedRun,
    questions: '[]',
    status: 'awaiting_human',
    createdAt: 1,
  })
  return { taskId, roundId }
}

async function openApplication(
  binding: Parameters<typeof createProviderHttpApplicationFromBinding>[0],
  home: string,
) {
  const application = await createProviderHttpApplicationFromBinding(binding, {
    token: 'tok',
    opencodeVersion: '1.14.99',
    dbVersion: 1,
    appHome: home,
    configPath: join(home, 'config.json'),
  })
  return {
    async request(method: 'GET' | 'POST', path: string, body?: unknown) {
      const response = await application.app.request(path, {
        method,
        headers: HEADERS,
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      })
      return { status: response.status, body: (await response.json()) as Record<string, unknown> }
    },
    close: () => application.dispose(),
  }
}

/** The database the two lives share: PostgreSQL's own; for SQLite a file with everything written so far. */
async function shareDatabase(harness: ProviderHarness, home: string): Promise<SharedDatabase> {
  const binding = harness.applicationBinding
  if (binding.provider === 'sqlite') {
    const path = join(home, 'db.sqlite')
    binding.db.$client.query('VACUUM INTO ?').run(path)
    return { provider: 'sqlite', path }
  }
  const [row] = await binding.runtime.providerPool().unsafe('SELECT current_database() AS name')
  const url = new URL(process.env[binding.databaseConfig.urlEnv]!)
  url.pathname = `/${String(row!['name'])}`
  return { provider: 'postgresql', url: url.toString(), generationId: binding.runtime.generationId }
}

async function until(what: string, condition: () => Promise<boolean> | boolean): Promise<void> {
  const deadline = Date.now() + 20_000
  while (!(await condition())) {
    if (Date.now() > deadline) throw new Error(`timed out: ${what}`)
    await Bun.sleep(20)
  }
}

type Cleanups = (() => Promise<unknown>)[]

/** Runs one task command and returns the ids its log line names, as a committed event records them. */
async function commandIds(run: () => Promise<void>) {
  const {
    lines: [command, ...more],
  } = await withLogLines('task command', run)
  expect(more).toEqual([])
  return {
    correlationRef: String(command!['correlationId']),
    causationRef: String(command!['operationId']),
  }
}

/**
 * A waiting task, canceled by its user in a process that has left since: which gates are still to be closed is known to
 * the database alone. `beforeSharing` adds to the database while it is still the harness's own.
 */
async function canceledTask(
  harness: ProviderHarness,
  home: string,
  cleanups: Cleanups,
  beforeSharing: (taskId: string) => Promise<void> = async () => {},
) {
  const { taskId, roundId } = await seedWaitingTask(harness.db)
  const canceling = await openApplication(harness.applicationBinding, home)
  const command = await commandIds(async () => {
    expect((await canceling.request('POST', `/api/tasks/${taskId}/cancel`)).status).toBe(200)
  })
  await canceling.close()
  // A gate that opened while the task was being canceled: closing it is announced by an event of its own.
  await nodeRunFixture(harness.db, {
    id: ulid(),
    taskId,
    nodeId: 'late-gate',
    status: 'awaiting_review',
    retryIndex: 0,
    iteration: 0,
    startedAt: 1,
  })
  await beforeSharing(taskId)
  const shared = await shareDatabase(harness, home)
  const opened = openSharedDatabase(shared)
  cleanups.unshift(() => opened.close())
  const db: PersistenceDb = opened.binding.db
  const firstLifeLog = join(home, 'first-life.log')
  const { committedEventDeliveries, committedEvents, clarifyRounds, nodeRuns, tasks } = tablesOf(db)
  return {
    taskId,
    command,
    provider: shared.provider,
    execute: opened.execute,
    /** The ids an event carries: which command wrote it. */
    causeOf: async (eventId: string) =>
      (
        await db
          .select({
            correlationRef: committedEvents.correlationRef,
            causationRef: committedEvents.causationRef,
          })
          .from(committedEvents)
          .where(eq(committedEvents.id, eventId))
      )[0],
    /** What the task's events are owed, in the order of the sequence; by default to the consumer under test. */
    deliveries: async (consumerId: string | null = CONSUMER) =>
      (
        await db
          .select({ delivery: committedEventDeliveries })
          .from(committedEventDeliveries)
          .innerJoin(committedEvents, eq(committedEvents.id, committedEventDeliveries.eventId))
          .where(
            and(
              eq(committedEvents.aggregateId, taskId),
              eq(committedEvents.family, 'task-lifecycle'),
              ...(consumerId === null ? [] : [eq(committedEventDeliveries.consumerId, consumerId)]),
            ),
          )
          .orderBy(asc(committedEvents.aggregateSeq), asc(committedEventDeliveries.consumerId))
      ).map(({ delivery }) => delivery),
    roundStatus: async () =>
      (
        await db
          .select({ status: clarifyRounds.status })
          .from(clarifyRounds)
          .where(eq(clarifyRounds.id, roundId))
      )[0]!.status,
    /** What closing the gates announced: one event per sweep that closed a node run. */
    sweeps: async () =>
      (await db.select({ ref: committedEvents.operationRef }).from(committedEvents))
        .map(({ ref }) => ref)
        .filter((ref) => ref.startsWith('terminal-sweep:')),
    /** Everything a consumer could have changed. */
    business: async () => ({
      tasks: await db.select().from(tasks),
      runs: await db.select().from(nodeRuns).orderBy(asc(nodeRuns.id)),
      rounds: await db.select().from(clarifyRounds),
      events: await db.select().from(committedEvents).orderBy(asc(committedEvents.id)),
    }),
    /** The deliveries the first life logged as failed. */
    failures: () =>
      (existsSync(firstLifeLog) ? readFileSync(firstLifeLog, 'utf8') : '')
        .split('\n')
        .filter((line) => line.endsWith('}'))
        .map((line) => JSON.parse(line) as Record<string, unknown>)
        .filter((line) => line['message'] === 'committed event delivery failed'),
    /** Runs the first life in a process of its own until `done`, and kills it there. */
    async firstLife(life: FirstLife, what: string, done: () => Promise<boolean> | boolean) {
      const child = spawnWorkerLife(shared, life, firstLifeLog)
      cleanups.unshift(async () => {
        child.kill('SIGKILL')
        await child.exited
      })
      await until(what, done)
      child.kill('SIGKILL')
      await child.exited
    },
    /** Starts the second life in this process, `ahead()` milliseconds after now. */
    secondLife(maxAttempts: number, ahead: () => number) {
      const life = startWorkerLife(db, {
        generation: 'second',
        maxAttempts,
        now: () => Date.now() + ahead(),
      })
      cleanups.unshift(() => life.stop())
      return {
        ...life,
        async looksForWork() {
          const from = life.cycles()
          await until('the second life keeps looking for work', () => life.cycles() > from + 5)
        },
      }
    },
    async application() {
      const application = await openApplication(opened.binding, home)
      cleanups.unshift(() => application.close())
      return application
    },
  }
}

async function withHome(run: (home: string, cleanups: Cleanups) => Promise<void>): Promise<void> {
  const home = mkdtempSync(join(tmpdir(), 'aw-delivery-restart-'))
  const cleanups: Cleanups = []
  try {
    await run(home, cleanups)
  } finally {
    for (const cleanup of cleanups) await cleanup()
    rmSync(home, { recursive: true, force: true })
  }
}

describeEachProvider('RFC-294 AC-17: a delivery across a process restart', (harness) => {
  test('a consumer killed after its effect and before its acknowledgement is delivered again, and changes nothing twice', async () => {
    await withHome(async (home, cleanups) => {
      const world = await canceledTask(harness, home, cleanups)
      // The process that committed the cancel woke nobody: what it committed can still be read, and is still owed.
      const application = await world.application()
      const task = await application.request('GET', `/api/tasks/${world.taskId}`)
      expect(task.body['status']).toBe('canceled')
      expect(await world.deliveries()).toMatchObject([{ state: 'pending', attemptCount: 0 }])
      expect(await world.roundStatus()).toBe('awaiting_human')

      await world.firstLife(
        { maxAttempts: MAX_ATTEMPTS, hangsBeforeAccept: true },
        'the first life closes the gates',
        async () => (await world.sweeps()).length > 0,
      )
      const effect = await world.business()
      expect(await world.roundStatus()).toBe('canceled')
      expect(await world.sweeps()).toEqual([`terminal-sweep:${world.taskId}:task-canceled`])
      const claimed = await world.deliveries()
      expect(claimed).toMatchObject([
        {
          state: 'claimed',
          attemptCount: 1,
          claimedBy: 'committed-events-first',
          acceptedAt: null,
        },
      ])

      // The dead process still holds the claim: the second life leaves it alone and serves the other consumers.
      let ahead = 0
      const second = world.secondLife(MAX_ATTEMPTS, () => ahead)
      await second.looksForWork()
      expect(second.closed).toEqual([])
      expect(await world.deliveries()).toEqual(claimed)

      // The claim runs out: the same event is delivered again, and finds everything done.
      ahead = HOUR
      await until('the delivery is accepted', async () =>
        (await world.deliveries()).every((delivery) => delivery.state === 'accepted'),
      )
      expect(second.closed).toEqual(['canceled'])
      expect(await world.business()).toEqual(effect)
      // One delivery per consumer, each settled for itself: only the interrupted one needed a second attempt.
      const settled = await world.deliveries(null)
      expect(settled.length).toBeGreaterThan(1)
      for (const delivery of settled)
        expect(delivery, delivery.consumerId).toMatchObject({
          state: 'accepted',
          attemptCount: delivery.consumerId === CONSUMER ? 2 : 1,
          replayGeneration: 0,
        })
    })
  })

  test('a dead letter stays dead, holds back its sequence, and one of two simultaneous retries delivers it once', async () => {
    await withHome(async (home, cleanups) => {
      const world = await canceledTask(harness, home, cleanups, async (taskId) => {
        // The next event of the same task, by the production writer: the same consumer owes it a delivery too.
        await databaseSessionFor(harness.db).transaction(
          async (tx) =>
            await appendTaskLifecycleTransitionCommittedEvent(tx, {
              taskId,
              lifecycleRevision: 1_000,
              previousStatus: 'canceled',
              status: 'done',
              errorSummary: null,
              occurredAt: Date.now(),
            }),
        )
        await installAbortTrigger(harness, FAULT)
        cleanups.push(() => dropAbortTrigger(harness, FAULT))
      })

      // ---- the first life: a process that fails to deliver until the attempts run out, and dies
      await world.firstLife({ maxAttempts: MAX_ATTEMPTS }, 'the first life gives up', () =>
        world.failures().some((failure) => failure['outcome'] === 'dead-letter'),
      )
      const dead = await world.deliveries()
      expect(dead).toHaveLength(2)
      expect(dead[0]).toMatchObject({
        state: 'dead-letter',
        attemptCount: MAX_ATTEMPTS,
        replayGeneration: 0,
        lastErrorSummary: FAULT.error,
        lastErrorCode: world.provider === 'sqlite' ? 'SQLITE_CONSTRAINT_TRIGGER' : 'P0001',
      })
      expect(dead[1]).toMatchObject({ state: 'pending', attemptCount: 0 })
      // From the command to the attempt and the instance that failed.
      expect(await world.causeOf(dead[0]!.eventId)).toEqual(world.command)
      expect(world.failures()).toMatchObject(
        ['retried', 'dead-letter'].map((outcome, index) => ({
          outcome,
          attempt: index + 1,
          eventId: dead[0]!.eventId,
          consumerId: CONSUMER,
          workerId: 'committed-events-first',
          errorSummary: FAULT.error,
          correlationId: world.command.correlationRef,
          causationId: world.command.causationRef,
        })),
      )

      // ---- the second life: the fault is gone, an hour has passed, and nobody asked for a retry
      await world.execute(
        world.provider === 'sqlite'
          ? `DROP TRIGGER ${FAULT.name}`
          : `DROP TRIGGER ${FAULT.name} ON ${FAULT.table}`,
      )
      const second = world.secondLife(MAX_ATTEMPTS, () => HOUR)
      await second.looksForWork()
      expect(await world.deliveries()).toEqual(dead)
      expect(second.closed).toEqual([])
      expect(await world.roundStatus()).toBe('awaiting_human')
      expect(await world.sweeps()).toEqual([])
      // Visible to an operator, with everything a retry needs.
      expect(await second.health()).toMatchObject({ status: 'unhealthy' })
      const application = await world.application()
      const page = await application.request(
        'GET',
        '/api/event-center/committed-deliveries/page?state=dead-letter',
      )
      expect(page.body['items']).toMatchObject([
        { consumerId: CONSUMER, canRetry: true, attemptCount: MAX_ATTEMPTS },
      ])

      // ---- two retries of what both callers saw, sent at the same moment
      const retry = () =>
        application.request(
          'POST',
          `/api/event-center/committed-deliveries/${encodeURIComponent(dead[0]!.eventId)}/${CONSUMER}/retry`,
          { observedLeaseEpoch: dead[0]!.leaseEpoch, observedUpdatedAt: dead[0]!.updatedAt },
        )
      const replies = (await Promise.all([retry(), retry()])).sort((a, b) => a.status - b.status)
      expect(replies.map(({ status }) => status)).toEqual([200, 409])
      expect(replies[1]!.body['code']).toBe('committed-event-retry-conflict')

      // The predecessor first, then what waited behind it; each effect once.
      await until('both deliveries are accepted', async () =>
        (await world.deliveries()).every((delivery) => delivery.state === 'accepted'),
      )
      expect(second.closed).toEqual(['canceled', 'done'])
      expect(await world.deliveries()).toMatchObject([
        { attemptCount: MAX_ATTEMPTS + 1, replayGeneration: 1 },
        { attemptCount: 1, replayGeneration: 0 },
      ])
      expect(await world.roundStatus()).toBe('canceled')
      expect(await world.sweeps()).toEqual([`terminal-sweep:${world.taskId}:task-canceled`])
      expect((await retry()).status).toBe(409)
      expect(await second.health()).toMatchObject({ status: 'healthy' })
    })
  })
})
