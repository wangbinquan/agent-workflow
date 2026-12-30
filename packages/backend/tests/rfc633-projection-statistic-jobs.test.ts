// RFC-633 §14 item 7 (design/RFC-633-observability-complete-live-statistics/design.md §9, §3.5,
// §8.1 "路径先定", §8.9, §10) — statistic jobs: a custom window's summary and actual spend computed
// in the background, shared by everyone who asks the same of the same units, on both engines.
//
// Why this test exists: a job is the only way a custom period (or a large scope of an account that
// sees only some units) gets numbers, and it runs on one instance for the pages of all of them. A
// share key that ignores the viewer shows one account another's units; one that includes the aspect
// recomputes the same summary for every tab; a cancel that stops the job for everyone takes it away
// from the other watchers; a stale flag that fires for units outside the window makes "统计之后有新
// 变化" meaningless; a restart that leaves jobs "running" leaves pages spinning forever. This file
// locks:
//   - the share key (scope, window, time zone, comparison and split, "only", viewer — not the
//     aspect, not the breakdowns, not the page of resolved alerts), and that asking again joins the
//     job as a watcher;
//   - cancel removes only the caller; the last watcher stops the job; a job of another viewer key
//     is not found;
//   - the runner: two at a time, oldest first, under a lease, progress in two steps, the job's own
//     viewer, the result kept 24 hours; a scope without actual spend has `actual: null`; failures
//     with their reason; a job canceled while it runs is never overwritten; a restart fails the
//     jobs left running; any instance may create a job and the executing one runs it;
//   - stale: a unit of the window projected again after the job finished, or deleted since — never
//     a unit outside the window, never a unit the viewer cannot see; a stale result is reused for
//     10 seconds (the refresh of viewers who see only some units, merged per share key);
//   - expiry after 24 hours (an expired result is not reused) and the purge of old ended jobs;
//   - `defer`: only for an account that sees only some units, only above the unit count, never for
//     a later page of resolved alerts;
//   - the `observation.job` frames: one per change, with the watchers.
//
// Takeover review (2026-12-02), each found in the first implementation and locked here:
//   - a person's request (`POST /jobs`) was computed again by itself once its result was stale and
//     ten seconds old, so coming back to a custom period showed a progress bar from 0% instead of
//     the result with "统计之后有新变化" — only the summary route's own refresh may start over;
//   - that refresh keyed a fixed period by the two ends each request carries (`to` is "now"), so
//     every refetch started another job and they piled up behind each other;
//   - two requests arriving together both found nothing and both started a job;
//   - the actual-spend step threw the finished summary away when a call's task was not projected
//     yet, although the read had just asked for it to be;
//   - `stop` waited for the jobs in progress — minutes, with the database freeze behind it;
//   - a failure of the failure write itself was an unhandled rejection.
//
// RFC-747 (gate, P-3): old jobs are dropped once a minute and the runner looks every second. The looks in between cleared the
// failures of the dropping, so one that failed every time was never told.
import { recordRounds, uncheckedRounds } from './helpers/jobOutcomes'
import { createStatisticJobMarkFence } from '@/modules/run-observability/application/statistics/statisticJobs'
import { afterEach, describe, expect, test } from 'bun:test'
import { eq } from 'drizzle-orm'

import {
  OBSERVATION_NOT_COVERED_CODE,
  type ObservationActual,
  type ObservationActualQuery,
  type ObservationJobRequest,
  type ObservationSummary,
  type ObservationSummaryQuery,
} from '@agent-workflow/shared'
import type { Actor } from './helpers/auth/actor'
import type { ObservationCaller } from '@/modules/run-observability/application/process/observationApi'
import { observationUnsupported } from '@/modules/run-observability/application/process/observationApi'
import { requestOf } from '@/modules/run-observability/application/process/observationScope'
import type { ObservationJob as BackgroundJob } from '@/modules/run-observability/application/projection/participants'
import {
  STATISTIC_JOB_ACTUAL_ATTEMPTS,
  STATISTIC_JOB_CONCURRENCY,
  STATISTIC_JOB_DEFER_UNITS,
  STATISTIC_JOB_REFRESH_MS,
  STATISTIC_JOB_RETENTION_MS,
  STATISTIC_JOB_SLIDE_SHARE,
  createStatisticJobs,
  jobRequestOf,
  openSpanOf,
  shareKeyOf,
  type StatisticJobQueries,
  type StatisticJobRecord,
  type StatisticJobStore,
} from '@/modules/run-observability/application/statistics/statisticJobs'
import { createProjectionStore } from '@/modules/run-observability/infrastructure/projection/projectionStore'
import { createStatisticJobQueries } from '@/modules/run-observability/infrastructure/statistics/jobQueries'
import { createStatisticJobStore } from '@/modules/run-observability/infrastructure/statistics/statisticJobStore'
import { ConflictError } from '@/platform/errors/domainErrors'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { describeEachProvider, type ProviderHarness } from './helpers/eachProvider'
import { eventually } from './helpers/eventually'
import { person } from './helpers/processMetricsFakes'
import {
  DAY_MS,
  HOUR_MS,
  MINUTE,
  SECOND,
  T0,
  deferred,
  handClock,
  macrotask,
  seedUnitRow,
  seedViewerRow,
} from './helpers/rfc633ProjectionFixtures'

const ADMIN = person('admin-1', 'admin', ['tasks:read:all'])
const ADMIN_2 = person('admin-2', 'admin', ['tasks:read:all'])
const ALICE = person('alice', 'user', ['tasks:read:own'])
const NOBODY = person('nobody', 'user', [])

const WINDOW: ObservationJobRequest = { from: T0, to: T0 + 7 * DAY_MS, tzOffset: 0, compare: 'off' }
const FINISHED = T0 + 10 * DAY_MS

const runners: BackgroundJob[] = []
afterEach(async () => {
  for (const runner of runners.splice(0)) await runner.stop()
})

/** The summary and the actual spend a job computes: recorded, held or failed as a test says. */
function computations() {
  const summaries: {
    readonly actor: ObservationCaller
    readonly query: ObservationSummaryQuery
  }[] = []
  const actuals: { readonly actor: ObservationCaller; readonly query: ObservationActualQuery }[] =
    []
  const holds = new Map<number, Promise<void>>()
  const summaryErrors = new Map<number, Error>()
  let actualError: Error | null = null
  let actualFailures = Number.POSITIVE_INFINITY
  return {
    summaries,
    actuals,
    /** Hold the summary of the job whose window starts at `from`. */
    hold(from: number) {
      const gate = deferred()
      holds.set(from, gate.promise)
      return gate
    },
    failSummary(from: number, error: Error) {
      summaryErrors.set(from, error)
    },
    /** Fail the actual spend with `error`: every time, or only the first `times` calls. */
    failActual(error: Error, times = Number.POSITIVE_INFINITY) {
      actualError = error
      actualFailures = times
    },
    async summary(actor: ObservationCaller, query: ObservationSummaryQuery) {
      summaries.push({ actor, query })
      await holds.get(query.from)
      const error = summaryErrors.get(query.from)
      if (error !== undefined) throw error
      return { kind: 'summary', from: query.from } as unknown as ObservationSummary
    },
    async actual(actor: ObservationCaller, query: ObservationActualQuery) {
      actuals.push({ actor, query })
      if (actualError !== null && actualFailures > 0) {
        actualFailures -= 1
        throw actualError
      }
      return { kind: 'actual', from: query.from } as unknown as ObservationActual
    },
  }
}

function jobsOf(
  harness: ProviderHarness,
  over: {
    readonly owner?: string
    readonly clock?: ReturnType<typeof handClock>
    readonly queries?: StatisticJobQueries
    readonly computed?: ReturnType<typeof computations>
    /** Wrap the store (a write that fails, …). */
    readonly store?: (store: StatisticJobStore) => StatisticJobStore
  } = {},
) {
  const owner = over.owner ?? 'instance-a'
  const clock = over.clock ?? handClock(FINISHED)
  const computed = over.computed ?? computations()
  const reported: unknown[] = []
  const rounds = recordRounds()
  let next = 0
  const realStore = createStatisticJobStore(harness.db)
  const jobs = createStatisticJobs({
    marks: createStatisticJobMarkFence(),
    store: over.store === undefined ? realStore : over.store(realStore),
    queries: over.queries ?? createStatisticJobQueries(harness.db),
    summary: (actor, query) => computed.summary(actor, query),
    actual: (actor, query) => computed.actual(actor, query),
    clock: clock.now,
    newId: () => `${owner}-job-${String(++next).padStart(3, '0')}`,
    owner,
    report: (error) => void reported.push(error),
    rounds,
    // The actual-spend step's waits, short enough for a test.
    actualWaitMs: 20,
  })
  const startRunner = () => {
    runners.push(jobs.runner)
    jobs.runner.start()
  }
  const stateOf = async (actor: Actor, jobId: string) =>
    (await jobs.get(actor, jobId))?.state ?? null
  const until = async (actor: Actor, jobId: string, state: string) =>
    await eventually(
      async () => await stateOf(actor, jobId),
      (value) => value === state,
      {
        what: `job ${jobId} ${state}`,
        timeoutMs: 15_000,
      },
    )
  return {
    jobs,
    clock,
    computed,
    reported,
    rounds: rounds.reports,
    startRunner,
    stateOf,
    until,
    owner,
  }
}

const recordOf = async (harness: ProviderHarness, jobId: string): Promise<StatisticJobRecord> => {
  const record = await createStatisticJobStore(harness.db).get(jobId)
  if (record === null) throw new Error(`no job ${jobId}`)
  return record
}

describe('RFC-633 §9 — the share key', () => {
  test('everything the numbers depend on, and the viewer; not the aspect or the breakdowns', () => {
    const key = (request: Partial<ObservationJobRequest>, viewer = 'all') =>
      shareKeyOf({ ...WINDOW, ...request } as ObservationJobRequest, viewer)
    expect(key({})).toBe(key({}))
    expect(key({}, 'user:alice')).not.toBe(key({}))
    expect(key({ tzOffset: 60 })).not.toBe(key({}))
    expect(key({ to: WINDOW.to + 1 })).not.toBe(key({}))
    expect(key({ type: 'workflow' })).not.toBe(key({}))
    expect(key({ type: 'workflow', capability: 'wf-1' })).not.toBe(key({ type: 'workflow' }))
    expect(key({ onlyKind: 'stage', only: 'design' })).not.toBe(key({}))
    expect(key({ compare: 'period' })).not.toBe(key({}))
    // The split matters only to a comparison by version.
    expect(key({ split: 3 })).toBe(key({}))
    expect(key({ compare: 'version', split: 3 })).not.toBe(key({ compare: 'version', split: 4 }))
  })

  test('a summary query’s job: every breakdown and the first page of resolved alerts are the job’s own', () => {
    const query = {
      ...WINDOW,
      type: 'workflow',
      capability: 'wf-1',
      onlyKind: 'stage',
      only: 'design',
      breakdowns: ['agent'],
      resolvedPage: 3,
    } as unknown as ObservationSummaryQuery
    expect(jobRequestOf(query)).toEqual({
      ...WINDOW,
      type: 'workflow',
      capability: 'wf-1',
      onlyKind: 'stage',
      only: 'design',
    })
  })
})

describeEachProvider('RFC-633 statistic jobs — watchers and cancel', (harness) => {
  test('asking again for the same share key joins the job; another viewer key or window is another job', async () => {
    const { jobs } = jobsOf(harness)
    const first = await jobs.request(ADMIN, WINDOW)
    expect(first).toMatchObject({
      state: 'pending',
      progress: { done: 0, total: 7, step: null },
      createdAt: FINISHED,
      startedAt: null,
      finishedAt: null,
      expiresAt: null,
      stale: false,
      result: null,
      error: null,
    })
    expect((await jobs.request(ADMIN_2, WINDOW)).id).toBe(first.id)
    expect((await recordOf(harness, first.id)).watchers).toEqual(['admin-1', 'admin-2'])
    // Asking twice does not count twice.
    await jobs.request(ADMIN, WINDOW)
    expect((await recordOf(harness, first.id)).watchers).toEqual(['admin-1', 'admin-2'])

    const restricted = await jobs.request(ALICE, WINDOW)
    expect(restricted.id).not.toBe(first.id)
    expect((await jobs.request(ADMIN, { ...WINDOW, tzOffset: 480 })).id).not.toBe(first.id)
  })

  test('leaving removes only the caller; the last watcher stops the job; another viewer key finds nothing', async () => {
    const { jobs } = jobsOf(harness)
    const job = await jobs.request(ADMIN, WINDOW)
    await jobs.request(ADMIN_2, WINDOW)
    expect(await jobs.get(ALICE, job.id)).toBeNull()
    expect(await jobs.cancel(ALICE, job.id)).toBeNull()

    expect((await jobs.cancel(ADMIN, job.id))?.state).toBe('pending')
    expect((await recordOf(harness, job.id)).watchers).toEqual(['admin-2'])
    const stopped = await jobs.cancel(ADMIN_2, job.id)
    expect(stopped).toMatchObject({ state: 'canceled', finishedAt: FINISHED })
    expect((await recordOf(harness, job.id)).watchers).toEqual([])
    // A canceled job is not shared: asking again starts a new one.
    expect((await jobs.request(ADMIN, WINDOW)).id).not.toBe(job.id)
  })
})

describeEachProvider('RFC-633 statistic jobs — the runner', (harness) => {
  test('two at a time, oldest first, each in two steps as its own viewer; the result kept 24 hours', async () => {
    const world = jobsOf(harness)
    const { jobs, computed } = world
    const gates = [computed.hold(T0), computed.hold(T0 + 1), computed.hold(T0 + 2)]
    const ids: string[] = []
    for (let index = 0; index < 3; index++)
      ids.push((await jobs.request(ADMIN, { ...WINDOW, from: T0 + index })).id)
    world.startRunner()
    await eventually(
      async () => computed.summaries.length,
      (count) => count === STATISTIC_JOB_CONCURRENCY,
      {
        what: 'two summaries under way',
        timeoutMs: 15_000,
      },
    )
    expect(computed.summaries.map((item) => item.query.from).sort((a, b) => a - b)).toEqual([
      T0,
      T0 + 1,
    ])
    expect(await jobs.get(ADMIN, ids[1]!)).toMatchObject({
      state: 'running',
      startedAt: FINISHED,
      progress: { done: 0, total: 7, step: 'units' },
    })
    expect((await recordOf(harness, ids[1]!)).claimedBy).toBe('instance-a')
    expect(await world.stateOf(ADMIN, ids[2]!)).toBe('pending')

    gates[0]!.resolve()
    await world.until(ADMIN, ids[0]!, 'done')
    // The third starts once a place is free.
    await eventually(
      async () => computed.summaries.length,
      (count) => count === 3,
      {
        what: 'the third summary',
        timeoutMs: 15_000,
      },
    )
    gates[1]!.resolve()
    gates[2]!.resolve()
    await world.until(ADMIN, ids[2]!, 'done')

    const done = await jobs.get(ADMIN, ids[0]!)
    expect(done).toMatchObject({
      state: 'done',
      progress: { done: 7, total: 7, step: null },
      finishedAt: FINISHED,
      expiresAt: FINISHED + STATISTIC_JOB_RETENTION_MS,
      stale: false,
      error: null,
      result: { summary: { kind: 'summary', from: T0 }, actual: { kind: 'actual', from: T0 } },
    })
    expect(STATISTIC_JOB_RETENTION_MS).toBe(24 * HOUR_MS)
    // As the job's viewer, every breakdown, the first page of resolved alerts; the actual spend of
    // the same window without the comparison.
    const asked = computed.summaries.find((item) => item.query.from === T0)!
    expect(asked.actor.user.id).toBe('admin-1')
    expect(asked.actor.permissions.has('tasks:read:all')).toBe(true)
    expect(asked.query).toEqual({ ...WINDOW, resolvedPage: 1 })
    expect(computed.actuals.find((item) => item.query.from === T0)?.query).toEqual({
      from: T0,
      to: WINDOW.to,
      tzOffset: 0,
    })
  }, 60_000)

  test('a scope without actual spend has none in the job', async () => {
    const world = jobsOf(harness)
    world.computed.failActual(observationUnsupported('actual-scope'))
    const job = await world.jobs.request(ADMIN, {
      ...WINDOW,
      type: 'workflow',
      onlyKind: 'stage',
      only: 'design',
    })
    world.startRunner()
    await world.until(ADMIN, job.id, 'done')
    expect((await world.jobs.get(ADMIN, job.id))?.result as unknown).toEqual({
      summary: { kind: 'summary', from: T0 },
      actual: null,
    })
    expect(world.reported).toEqual([])
  }, 30_000)

  test('a failure fails the job with its reason; a window not covered yet is told apart', async () => {
    const world = jobsOf(harness)
    world.computed.failSummary(
      T0,
      new ConflictError(OBSERVATION_NOT_COVERED_CODE, 'still being built'),
    )
    world.computed.failSummary(T0 + 1, new Error('the database went away'))
    const notCovered = await world.jobs.request(ADMIN, WINDOW)
    const broken = await world.jobs.request(ADMIN, { ...WINDOW, from: T0 + 1 })
    world.startRunner()
    await world.until(ADMIN, notCovered.id, 'failed')
    await world.until(ADMIN, broken.id, 'failed')
    expect((await world.jobs.get(ADMIN, notCovered.id))?.error).toBe('not-covered')
    expect(await world.jobs.get(ADMIN, broken.id)).toMatchObject({ error: 'failed', result: null })
    expect(world.reported).toHaveLength(2)
    // RFC-747: a job that fails shows it itself; the runner that took it did its round.
    expect(new Set(world.rounds)).toEqual(new Set(['ended']))
  }, 30_000)

  test('a job canceled while it runs is never overwritten by its runner', async () => {
    const world = jobsOf(harness)
    const gate = world.computed.hold(T0)
    const job = await world.jobs.request(ADMIN, WINDOW)
    world.startRunner()
    await eventually(
      async () => world.computed.summaries.length,
      (count) => count === 1,
      {
        what: 'the summary under way',
        timeoutMs: 15_000,
      },
    )
    expect((await world.jobs.cancel(ADMIN, job.id))?.state).toBe('canceled')
    gate.resolve()
    // The runner finds it is no longer its job at its next step and stops without writing.
    await eventually(
      async () => (await recordOf(harness, job.id)).claimedBy,
      (owner) => owner === null,
      {
        what: 'the claim released',
      },
    )
    await world.jobs.runner.stop()
    const record = await recordOf(harness, job.id)
    expect({ state: record.state, result: record.result }).toEqual({
      state: 'canceled',
      result: null,
    })
    expect(world.computed.actuals).toEqual([])
  }, 30_000)

  test('a restart fails the jobs a gone runner left running', async () => {
    const store = createStatisticJobStore(harness.db)
    const before = jobsOf(harness, { owner: 'instance-gone' })
    const job = await before.jobs.request(ADMIN, WINDOW)
    expect(
      (await store.claim('instance-gone', FINISHED, 60_000, 5)).map((record) => record.jobId),
    ).toEqual([job.id])
    expect((await recordOf(harness, job.id)).state).toBe('running')
    const after = jobsOf(harness, { owner: 'instance-b' })
    after.startRunner()
    await after.until(ADMIN, job.id, 'failed')
    expect((await after.jobs.get(ADMIN, job.id))?.error).toBe('restarted')
    expect(after.computed.summaries).toEqual([])
  }, 30_000)

  test('any instance may create a job; the instance that holds execution runs it', async () => {
    const standby = jobsOf(harness, { owner: 'standby' })
    const executing = jobsOf(harness, { owner: 'executing' })
    executing.startRunner()
    const job = await standby.jobs.request(ADMIN, WINDOW)
    executing.jobs.runner.wake?.()
    await standby.until(ADMIN, job.id, 'done')
    expect(standby.computed.summaries).toEqual([])
    expect(executing.computed.summaries).toHaveLength(1)
  }, 30_000)
})

describeEachProvider('RFC-633 statistic jobs — staleness and refresh', (harness) => {
  async function seedWindow() {
    const db = harness.db
    await seedUnitRow(db, {
      unitId: 'in-window',
      startedAt: T0 + DAY_MS,
      lastProjectedAt: T0 + DAY_MS,
      ownerUserId: 'alice',
    })
    await seedViewerRow(db, { unitId: 'in-window', userId: 'alice' })
    await seedUnitRow(db, {
      unitId: 'outside',
      startedAt: T0 - DAY_MS,
      lastProjectedAt: T0 - DAY_MS,
    })
    await seedUnitRow(db, {
      unitId: 'hidden',
      startedAt: T0 + 2 * DAY_MS,
      lastProjectedAt: T0 + 2 * DAY_MS,
      ownerUserId: 'bob',
    })
    await seedViewerRow(db, { unitId: 'hidden', userId: 'bob' })
  }
  const projectedAgain = async (unitId: string, at: number) => {
    const u = tablesOf(harness.db).observationUnits
    await harness.db.update(u).set({ lastProjectedAt: at }).where(eq(u.unitId, unitId))
  }

  test('stale once a unit of the window is projected again after the job finished, or deleted; never for a unit outside it', async () => {
    await seedWindow()
    const world = jobsOf(harness)
    const job = await world.jobs.request(ADMIN, WINDOW)
    world.startRunner()
    await world.until(ADMIN, job.id, 'done')
    const stale = async () => (await world.jobs.get(ADMIN, job.id))?.stale
    expect(await stale()).toBe(false)
    await projectedAgain('outside', FINISHED + SECOND)
    expect(await stale()).toBe(false)
    await projectedAgain('in-window', FINISHED)
    expect(await stale()).toBe(false)
    await projectedAgain('in-window', FINISHED + SECOND)
    expect(await stale()).toBe(true)
  }, 30_000)

  test('a unit of the window deleted after the job finished makes it stale', async () => {
    await seedWindow()
    const world = jobsOf(harness)
    const job = await world.jobs.request(ADMIN, WINDOW)
    world.startRunner()
    await world.until(ADMIN, job.id, 'done')
    await harness.session.transaction(async (tx) => {
      await createProjectionStore(harness.db).tombstoneInTx(tx, ['hidden'], FINISHED + SECOND)
    })
    expect((await world.jobs.get(ADMIN, job.id))?.stale).toBe(true)
  }, 30_000)

  test('an account that sees only some units: its job is stale only for its own units, and refreshed at most every 10 seconds', async () => {
    await seedWindow()
    const world = jobsOf(harness)
    const job = await world.jobs.request(ALICE, WINDOW)
    world.startRunner()
    await world.until(ALICE, job.id, 'done')
    await projectedAgain('hidden', FINISHED + SECOND)
    expect((await world.jobs.get(ALICE, job.id))?.stale).toBe(false)
    await projectedAgain('in-window', FINISHED + SECOND)
    expect((await world.jobs.get(ALICE, job.id))?.stale).toBe(true)

    // The summary route's own refresh (`auto`): within the refresh interval the stale result is
    // what everyone asking gets; after it the result is computed again by itself.
    world.clock.set(FINISHED + STATISTIC_JOB_REFRESH_MS - 1)
    expect((await world.jobs.request(ALICE, WINDOW, { auto: true })).id).toBe(job.id)
    world.clock.set(FINISHED + STATISTIC_JOB_REFRESH_MS)
    const refreshed = await world.jobs.request(ALICE, WINDOW, { auto: true })
    expect(refreshed.id).not.toBe(job.id)
    await world.until(ALICE, refreshed.id, 'done')
    // A result that still holds is reused however long after.
    world.clock.set(FINISHED + 10 * STATISTIC_JOB_REFRESH_MS)
    expect((await world.jobs.request(ALICE, WINDOW, { auto: true })).id).toBe(refreshed.id)
  }, 60_000)

  test('a result expires after 24 hours; expired results and old ended jobs are dropped', async () => {
    const world = jobsOf(harness)
    const job = await world.jobs.request(ADMIN, WINDOW)
    world.startRunner()
    await world.until(ADMIN, job.id, 'done')
    await world.jobs.runner.stop()
    world.clock.set(FINISHED + STATISTIC_JOB_RETENTION_MS + 1)
    const store = createStatisticJobStore(harness.db)
    // An old failed job and a recent canceled one, a pending one.
    const old = await world.jobs.request(ADMIN, { ...WINDOW, from: T0 + 1 })
    expect(await store.claim('instance-a', world.clock.now(), 60_000, 1)).toHaveLength(1)
    await store.fail(old.id, 'instance-a', 'failed', world.clock.now())
    const recent = await world.jobs.request(ADMIN, { ...WINDOW, from: T0 + 2 })
    await world.jobs.cancel(ADMIN, recent.id)
    const pending = await world.jobs.request(ADMIN, { ...WINDOW, from: T0 + 3 })

    // The expired result is not handed out again.
    const again = await world.jobs.request(ADMIN, WINDOW)
    expect(again.id).not.toBe(job.id)

    expect(await store.purge(world.clock.now())).toBe(1)
    expect(await store.get(job.id)).toBeNull()
    expect(await store.purge(world.clock.now() + STATISTIC_JOB_RETENTION_MS)).toBe(2)
    expect(await store.get(old.id)).toBeNull()
    expect(await store.get(recent.id)).toBeNull()
    expect((await store.get(pending.id))?.state).toBe('pending')
    expect((await store.get(again.id))?.state).toBe('pending')
  }, 30_000)
})

describeEachProvider('RFC-633 statistic jobs — the path is chosen by count (defer)', (harness) => {
  const query = (over: Partial<ObservationSummaryQuery> = {}) =>
    ({ ...WINDOW, resolvedPage: 1, ...over }) as ObservationSummaryQuery

  test('only an account that sees only some units, only above the unit count, never for a later page of alerts', async () => {
    let units = STATISTIC_JOB_DEFER_UNITS
    const counted: unknown[] = []
    const world = jobsOf(harness, {
      queries: {
        changedSince: async () => false,
        async count(scope) {
          counted.push(scope)
          return units
        },
      },
    })
    const defer = (actor: Actor, summaryQuery: ObservationSummaryQuery) =>
      world.jobs.defer(actor, summaryQuery, requestOf(actor, summaryQuery))

    expect(await defer(ADMIN, query())).toBeNull()
    expect(await defer(NOBODY, query())).toBeNull()
    expect(await defer(ALICE, query())).toBeNull()
    units = STATISTIC_JOB_DEFER_UNITS + 1
    expect(await defer(ALICE, query({ resolvedPage: 2 }))).toBeNull()
    const followed = await defer(
      ALICE,
      query({ breakdowns: ['agent'] } as Partial<ObservationSummaryQuery>),
    )
    expect(followed?.job.state).toBe('pending')
    // The same summary asked again follows the same job.
    expect((await defer(ALICE, query()))?.job.id).toBe(followed?.job.id)
    expect((await recordOf(harness, followed!.job.id)).request).toEqual(WINDOW)
    // The count is of the viewer's own units.
    expect(counted.at(-1)).toMatchObject({
      from: WINDOW.from,
      to: WINDOW.to,
      viewer: { userId: 'alice', canReadAll: false },
    })
  })
})

describeEachProvider('RFC-633 statistic jobs — frames for the watchers', (harness) => {
  test('one frame per change of state or progress, with the job’s watchers', async () => {
    const world = jobsOf(harness)
    const job = await world.jobs.request(ADMIN, WINDOW)
    await world.jobs.request(ADMIN_2, WINDOW)
    expect(await world.jobs.frames(0)).toEqual([
      {
        frame: {
          type: 'observation.job',
          id: job.id,
          state: 'pending',
          done: 0,
          total: 7,
          step: null,
        },
        watchers: ['admin-1', 'admin-2'],
      },
    ])
    expect(await world.jobs.frames(0)).toEqual([])

    world.startRunner()
    await world.until(ADMIN, job.id, 'done')
    expect(await world.jobs.frames(FINISHED - 2 * SECOND)).toEqual([
      {
        frame: {
          type: 'observation.job',
          id: job.id,
          state: 'done',
          done: 7,
          total: 7,
          step: null,
        },
        watchers: ['admin-1', 'admin-2'],
      },
    ])
    expect(await world.jobs.frames(FINISHED - 2 * SECOND)).toEqual([])
    // A job that ended before the poll's window is no longer read.
    expect(await world.jobs.frames(FINISHED + SECOND)).toEqual([])
  }, 30_000)

  test('RFC-633 P1-3/P1-4/P2-2: force bypasses 10s reuse, upfront coverage rejects 409, and changedSince tracks platform & compare=period', async () => {
    // 1. Upfront coverage rejects uncovered custom window with 409 before inserting any job.
    const clock = handClock(FINISHED)
    const store = createStatisticJobStore(harness.db)
    const uncoveredJobs = createStatisticJobs({
      marks: createStatisticJobMarkFence(),
      store,
      queries: createStatisticJobQueries(harness.db),
      summary: async () => ({ kind: 'summary' }) as unknown as ObservationSummary,
      actual: async () => null,
      coverage: async () => ({
        coveredFrom: T0 + 3 * DAY_MS,
        complete: false,
        backfill: { done: 100, total: 1000 },
        lagMs: null,
        failedUnits: 0,
        unfinishedProjected: true,
        version: 1,
      }),
      clock: clock.now,
      newId: () => `uncovered-${Math.random()}`,
      owner: 'instance-a',
      report: () => {},
      rounds: uncheckedRounds(),
    })
    await expect(uncoveredJobs.request(ADMIN, WINDOW)).rejects.toMatchObject({
      code: OBSERVATION_NOT_COVERED_CODE,
      category: 'conflict',
    })

    // 2. Explicit `force: true` starts a new job immediately even within the 10s refresh window.
    const world = jobsOf(harness)
    const first = await world.jobs.request(ADMIN, WINDOW)
    world.startRunner()
    await world.until(ADMIN, first.id, 'done')
    // Non-forced within 10s reuses `first`.
    expect((await world.jobs.request(ADMIN, WINDOW)).id).toBe(first.id)
    // Forced starts a fresh job immediately.
    const forced = await world.jobs.request(ADMIN, { ...WINDOW, force: true })
    expect(forced.id).not.toBe(first.id)

    // 3. `changedSince` detects previous-period unit updates (`compare: 'period'`) & platform calls.
    const compareWindow: ObservationJobRequest = { ...WINDOW, compare: 'period' }
    const compareJob = await world.jobs.request(ADMIN, compareWindow)
    await world.until(ADMIN, compareJob.id, 'done')
    expect((await world.jobs.get(ADMIN, compareJob.id))?.stale).toBe(false)
    await seedUnitRow(harness.db, {
      unitId: 'prev-period-unit',
      startedAt: WINDOW.from - 2 * DAY_MS,
      lastProjectedAt: FINISHED + 1_000,
    })
    expect((await world.jobs.get(ADMIN, compareJob.id))?.stale).toBe(true)

    const platformJob = await world.jobs.request(ADMIN, { ...WINDOW, type: 'platform' })
    await world.until(ADMIN, platformJob.id, 'done')
    expect((await world.jobs.get(ADMIN, platformJob.id))?.stale).toBe(false)
    const { observationCalls } = tablesOf(harness.db)
    await harness.db.insert(observationCalls).values({
      id: 'plat-call-stale',
      purpose: 'system',
      taskId: null,
      nodeRunId: null,
      systemKind: 'commit',
      systemLabel: 'commit',
      ownerUserId: ADMIN.user.id,
      agentId: null,
      agentName: 'sys',
      runtimeId: null,
      runtimeName: null,
      protocol: 'http',
      status: 'done',
      startedAt: WINDOW.from + HOUR_MS,
      endedAt: WINDOW.from + HOUR_MS + 100,
      usageState: 'complete',
      inputTokens: 10,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: 5,
      reasoningTokens: 0,
      costNano: 100,
      costState: 'priced',
      updatedAt: FINISHED + 2_000,
    })
    expect((await world.jobs.get(ADMIN, platformJob.id))?.stale).toBe(true)
  }, 30_000)
})

describe('RFC-633 §8.10 / §9 — a fixed period refreshed by itself shares by span', () => {
  test('a window that ends now is open; one that ended more than a minute ago is closed', () => {
    const now = FINISHED
    expect(openSpanOf({ from: now - 7 * DAY_MS, to: now }, now)).toBe((7 * DAY_MS) / 30_000)
    expect(openSpanOf({ from: now - 7 * DAY_MS - 59_000, to: now - 59_000 }, now)).toBe(
      (7 * DAY_MS) / 30_000,
    )
    expect(openSpanOf({ from: now - 7 * DAY_MS, to: now - 61_000 }, now)).toBeNull()
    // The span is what the key holds: the two ends are not.
    const a = { from: now - DAY_MS, to: now, tzOffset: 0, compare: 'off' } as const
    const b = { ...a, from: a.from + 5_000, to: a.to + 5_000 }
    expect(shareKeyOf(a, 'user:alice', 2_880)).toBe(shareKeyOf(b, 'user:alice', 2_880))
    expect(shareKeyOf(a, 'user:alice')).not.toBe(shareKeyOf(b, 'user:alice'))
    expect(shareKeyOf(a, 'user:alice', 2_880)).not.toBe(shareKeyOf(a, 'user:alice'))
    expect(shareKeyOf(a, 'user:alice', 2_880)).not.toBe(shareKeyOf(a, 'user:bob', 2_880))
  })
})

describeEachProvider('RFC-633 statistic jobs — reuse, open windows, admission', (harness) => {
  const span = 7 * DAY_MS
  const open = (at: number): ObservationJobRequest => ({
    from: at - span,
    to: at,
    tzOffset: 0,
    compare: 'off',
  })
  const projectedAt = async (unitId: string, at: number) => {
    const u = tablesOf(harness.db).observationUnits
    await harness.db.update(u).set({ lastProjectedAt: at }).where(eq(u.unitId, unitId))
  }

  test('a person’s request is handed the finished result as it is — it says it is stale — until it forces a new one', async () => {
    await seedUnitRow(harness.db, {
      unitId: 'in-window',
      startedAt: T0 + DAY_MS,
      lastProjectedAt: T0 + DAY_MS,
    })
    const world = jobsOf(harness)
    const job = await world.jobs.request(ADMIN, WINDOW)
    world.startRunner()
    await world.until(ADMIN, job.id, 'done')
    await projectedAt('in-window', FINISHED + SECOND)

    // Hours later, by someone else: the same result, marked stale — not a new computation.
    world.clock.set(FINISHED + 5 * HOUR_MS)
    const again = await world.jobs.request(ADMIN_2, WINDOW)
    expect(again).toMatchObject({ id: job.id, state: 'done', stale: true })
    expect(again.result).not.toBeNull()
    expect(world.computed.summaries).toHaveLength(1)
    expect((await recordOf(harness, job.id)).watchers).toEqual(['admin-1', 'admin-2'])

    // "重新统计" is the only thing that starts over.
    const forced = await world.jobs.request(ADMIN_2, { ...WINDOW, force: true })
    expect(forced.id).not.toBe(job.id)
    await world.until(ADMIN_2, forced.id, 'done')
    expect(world.computed.summaries).toHaveLength(2)
  }, 60_000)

  test('the summary route’s refresh of a fixed period: requests a moment apart are one job; it starts over only for a change in the window as it stands now, or a window that slid away', async () => {
    const now = FINISHED
    await seedUnitRow(harness.db, {
      unitId: 'mine',
      startedAt: now - DAY_MS,
      lastProjectedAt: now - DAY_MS,
    })
    await seedViewerRow(harness.db, { unitId: 'mine', userId: 'alice' })
    const world = jobsOf(harness, { clock: handClock(now) })
    const auto = (at: number) => world.jobs.request(ALICE, open(at), { auto: true })

    const first = await auto(now)
    // Five seconds later the page reads again: the same view, the same job — not a second one.
    world.clock.set(now + 5 * SECOND)
    expect((await auto(now + 5 * SECOND)).id).toBe(first.id)
    // A person's own request of that window is keyed by its two ends: another job.
    const explicit = await world.jobs.request(ALICE, open(now))
    expect(explicit.id).not.toBe(first.id)

    world.startRunner()
    await world.until(ALICE, first.id, 'done')
    await world.until(ALICE, explicit.id, 'done')
    const finished = now + 5 * SECOND
    // The job computed the window it was first asked for.
    expect((await recordOf(harness, first.id)).request).toEqual(open(now))

    // Inside the refresh interval: the result, whatever happened.
    await projectedAt('mine', finished + SECOND)
    world.clock.set(finished + STATISTIC_JOB_REFRESH_MS - 1)
    expect((await auto(world.clock.now())).id).toBe(first.id)
    // After it, a unit of the window changed since: computed again.
    world.clock.set(finished + STATISTIC_JOB_REFRESH_MS)
    const second = await auto(world.clock.now())
    expect(second.id).not.toBe(first.id)
    await world.until(ALICE, second.id, 'done')
    const secondFinished = world.clock.now()

    // Nothing changed and the window slid a little: the same result, half an hour later too.
    world.clock.set(secondFinished + 30 * MINUTE)
    expect((await auto(world.clock.now())).id).toBe(second.id)
    // A unit that started after the result was computed is in the window as it stands now.
    await seedUnitRow(harness.db, {
      unitId: 'newer',
      startedAt: secondFinished + 10 * MINUTE,
      lastProjectedAt: secondFinished + 10 * MINUTE,
    })
    await seedViewerRow(harness.db, { unitId: 'newer', userId: 'alice' })
    const third = await auto(world.clock.now())
    expect(third.id).not.toBe(second.id)
    await world.until(ALICE, third.id, 'done')
    const thirdFinished = world.clock.now()

    // Nothing changes any more, but the window slides on: past its share of the span, the result
    // is of another window and is computed again.
    const slide = span * STATISTIC_JOB_SLIDE_SHARE
    world.clock.set(thirdFinished + slide - SECOND)
    expect((await auto(world.clock.now())).id).toBe(third.id)
    world.clock.set(thirdFinished + slide + SECOND)
    expect((await auto(world.clock.now())).id).not.toBe(third.id)
  }, 60_000)

  // The implementation gate of 2026-12-02: reuse asked only whether units of the window were
  // projected after the job finished. A unit that started after the window the job computed —
  // and was projected while the job waited or ran — is in the window asked for now, is not in
  // the result, and was no "change since it finished": the result was handed back without it.
  test('a result is not reused for a window that holds units started after the one it was computed for', async () => {
    const now = FINISHED
    await seedUnitRow(harness.db, {
      unitId: 'mine',
      startedAt: now - DAY_MS,
      lastProjectedAt: now - DAY_MS,
    })
    await seedViewerRow(harness.db, { unitId: 'mine', userId: 'alice' })
    const world = jobsOf(harness, { clock: handClock(now) })
    const auto = (at: number) => world.jobs.request(ALICE, open(at), { auto: true })

    // Asked for at `now`; it waits for its turn, and finishes three minutes later.
    const job = await auto(now)
    world.clock.set(now + 3 * MINUTE)
    // Meanwhile a task starts, ends and is projected.
    await seedUnitRow(harness.db, {
      unitId: 'meanwhile',
      startedAt: now + MINUTE,
      lastProjectedAt: now + 2 * MINUTE,
    })
    await seedViewerRow(harness.db, { unitId: 'meanwhile', userId: 'alice' })
    world.startRunner()
    await world.until(ALICE, job.id, 'done')
    expect((await recordOf(harness, job.id)).request).toEqual(open(now))

    // Ten minutes after the first request the page reads again. Nothing was projected since the
    // job finished, the window slid only a little — but it now holds a unit the result has not.
    world.clock.set(now + 10 * MINUTE)
    const again = await auto(now + 10 * MINUTE)
    expect(again.id).not.toBe(job.id)
    await world.until(ALICE, again.id, 'done')

    // With nothing newer than its window, the same span is reused as before.
    world.clock.set(now + 20 * MINUTE)
    expect((await auto(now + 20 * MINUTE)).id).toBe(again.id)
  }, 60_000)

  test('two requests of one share key arriving together start one job', async () => {
    const world = jobsOf(harness)
    const [a, b, c] = await Promise.all([
      world.jobs.request(ADMIN, WINDOW),
      world.jobs.request(ADMIN_2, WINDOW),
      world.jobs.request(ADMIN, WINDOW),
    ])
    expect(new Set([a.id, b.id, c.id]).size).toBe(1)
    expect([...(await recordOf(harness, a.id)).watchers].sort()).toEqual(['admin-1', 'admin-2'])
    const j = tablesOf(harness.db).observationStatisticJobs
    expect(await harness.db.select({ id: j.jobId }).from(j)).toHaveLength(1)
  }, 30_000)
})

describeEachProvider('RFC-633 statistic jobs — the runner under failure and stop', (harness) => {
  const notCovered = () => new ConflictError(OBSERVATION_NOT_COVERED_CODE, 'still being built')

  test('the actual spend waits for the tasks its read asked to be projected; the summary is not thrown away', async () => {
    const world = jobsOf(harness)
    world.computed.failActual(notCovered(), 2)
    const job = await world.jobs.request(ADMIN, WINDOW)
    world.startRunner()
    await world.until(ADMIN, job.id, 'done')
    expect(world.computed.summaries).toHaveLength(1)
    expect(world.computed.actuals).toHaveLength(3)
    expect((await world.jobs.get(ADMIN, job.id))?.result).toMatchObject({
      summary: { kind: 'summary' },
      actual: { kind: 'actual' },
    })
    expect(world.reported).toEqual([])
  }, 30_000)

  test('a window whose calls stay unplaced fails as not covered, after every attempt', async () => {
    const world = jobsOf(harness)
    world.computed.failActual(notCovered())
    const job = await world.jobs.request(ADMIN, WINDOW)
    world.startRunner()
    await world.until(ADMIN, job.id, 'failed')
    expect(world.computed.actuals).toHaveLength(STATISTIC_JOB_ACTUAL_ATTEMPTS)
    expect((await world.jobs.get(ADMIN, job.id))?.error).toBe('not-covered')
  }, 30_000)

  test('stopping hands a job in progress back instead of waiting for it; the next start runs it again', async () => {
    const world = jobsOf(harness)
    const gate = world.computed.hold(T0)
    const job = await world.jobs.request(ADMIN, WINDOW)
    world.startRunner()
    await world.until(ADMIN, job.id, 'running')
    await eventually(
      async () => world.computed.summaries.length,
      (count) => count === 1,
      { what: 'the summary started', timeoutMs: 15_000 },
    )

    const began = performance.now()
    await world.jobs.runner.stop()
    // The summary is still held: stop did not wait for it (a grace of two seconds, not minutes).
    expect(performance.now() - began).toBeLessThan(6_000)
    expect(await recordOf(harness, job.id)).toMatchObject({
      state: 'pending',
      claimedBy: null,
      startedAt: null,
      progress: { done: 0, step: null },
    })

    // The run that was handed back finishes its computation and writes nothing.
    gate.resolve()
    await macrotask()
    await macrotask()
    expect((await recordOf(harness, job.id)).state).toBe('pending')
    expect(world.reported).toEqual([])

    world.jobs.runner.start()
    await world.until(ADMIN, job.id, 'done')
    expect(world.computed.summaries).toHaveLength(2)
  }, 60_000)

  test('a failure that cannot be written is reported, the runner goes on, and the failure is written with a later round', async () => {
    let refused = 0
    const world = jobsOf(harness, {
      store: (store) => ({
        ...store,
        async fail(jobId, owner, error, now) {
          // The database is away for that one write.
          if (jobId.endsWith('-001') && refused++ === 0)
            throw new Error('the failure could not be written')
          await store.fail(jobId, owner, error, now)
        },
      }),
    })
    world.computed.failSummary(T0, new Error('the summary broke'))
    const broken = await world.jobs.request(ADMIN, WINDOW)
    const fine = await world.jobs.request(ADMIN, { ...WINDOW, from: T0 + 1 })
    world.startRunner()
    await world.until(ADMIN, fine.id, 'done')
    // Not left "running" — its watchers looking at a progress bar — until the next restart.
    await world.until(ADMIN, broken.id, 'failed')
    expect(await world.jobs.get(ADMIN, broken.id)).toMatchObject({ error: 'failed', result: null })
    expect(world.reported.map((error) => (error as Error).message)).toEqual([
      'the summary broke',
      'the failure could not be written',
    ])
  }, 30_000)

  test('RFC-747: old jobs that cannot be dropped are counted at every try, and the looks in between do not clear it', async () => {
    let away = true
    let looks = 0
    const world = jobsOf(harness, {
      store: (store) => ({
        ...store,
        async purge(now) {
          if (away) throw new Error('the old jobs cannot be dropped')
          return await store.purge(now)
        },
        async claim(...args) {
          looks += 1
          return await store.claim(...args)
        },
      }),
    })
    const failed = 'failed: the old jobs cannot be dropped'
    /** Two more looks for work: the second begins once the first has said how it ended. */
    const looked = async () => {
      const seen = looks
      world.jobs.runner.wake?.()
      await eventually(
        async () => looks,
        (count) => count >= seen + 2,
        { what: 'two more looks', timeoutMs: 15_000 },
      )
    }
    world.startRunner()
    await looked()
    expect(world.rounds).toEqual([failed])

    world.clock.advance(MINUTE)
    await looked()
    expect(world.rounds).toEqual([failed, failed])

    away = false
    world.clock.advance(MINUTE)
    await looked()
    expect(world.rounds.slice(0, 3)).toEqual([failed, failed, 'ended'])
  }, 60_000)
})
