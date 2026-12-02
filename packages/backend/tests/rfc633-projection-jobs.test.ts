// RFC-633 §14 items 3, 5, 6 (design/RFC-633-observability-complete-live-statistics/design.md §5.2–
// §5.5, §6, §7.1, §10) — the statistics projection's background work, on both engines: the drain
// loop and what rides on it (startup marks, the 60-second sweep, the age review), the history
// backfill, the daily retention, and the per-instance version poller that sends `/ws/observation`
// frames.
//
// Why this test exists: the signals of §2.3 can be lost (a crash between a write and its hint, a
// dead-lettered delivery); the loop's own marks are what repair that, and they must neither flood
// the live part (old interrupted units are `review`, not `transition`) nor leave a gap. The
// backfill decides what every page may show (`coveredFrom`): it may only move back over pages that
// are projected. And every serving instance learns what moved from the persisted versions. This
// file locks, with a hand-moved clock and the real store:
//   - §5.4 startup table: ended since the last completed drain (interrupted at the restart
//     included) and not-yet-terminal units → transition; interrupted units of any age → review;
//     marks already waiting keep their reason; the first start ever has no "since";
//   - §5.3: the sweep of running tasks and active cases every 60 s; §5.4: the review of units whose
//     terminal moment turned 1 h and 24 h old, minute by minute, its progress persisted;
//   - §5.2 / §6: an empty claim records the drain time; "every unfinished unit projected" once no
//     live-part mark is left, never cleared; a slice moves its scopes' versions with one frame and
//     writes the marks it found; a failing slice is reported and the loop goes on; stop waits for
//     the slice in progress; the budgets and the background share;
//   - §6: the backfill cursor (tasks by start and id, cases by id, newest first, inside retention),
//     coverage that advances only after the previous page drained, resumption after a restart,
//     and no full coverage before the last page is projected;
//   - §7.1: retention once a day, in chunks;
//   - §10: `observation.changed` once per moved version, `observation.job` to the job's watchers
//     only, `observation.lag` every 5 s when it changed, `observation.backfill` while it runs and
//     once when complete; the hint merger every 100 ms.
import { afterEach, expect, test } from 'bun:test'
import { sql } from 'drizzle-orm'

import type { ObservationWsMessage } from '@agent-workflow/shared'
import {
  PROJECTION_BUDGETS,
  PROJECTION_RETENTION_MS,
  PROJECTION_STATE_KEYS,
  coverageOf,
  createFrameHub,
  createProjectionJobs,
  type DrainBudget,
} from '@/modules/run-observability/application/projection/jobs'
import { createMarkCommands } from '@/modules/run-observability/application/projection/marks'
import type { ObservationJob } from '@/modules/run-observability/application/projection/participants'
import type { ClaimedUnit } from '@/modules/run-observability/application/projection/ports'
import {
  createProjector,
  type Projector,
} from '@/modules/run-observability/application/projection/projector'
import { createProjectionStore } from '@/modules/run-observability/infrastructure/projection/projectionStore'
import type { ProcessTaskUnitRow } from '@/platform/contracts/processFacts'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { describeEachProvider, type ProviderHarness } from './helpers/eachProvider'
import { eventually } from './helpers/eventually'
import {
  caseRow,
  fakeProcessSources,
  taskUnit,
  type FakeProcessData,
} from './helpers/processMetricsFakes'
import {
  DAY_MS,
  HOUR_MS,
  MINUTE,
  SECOND,
  T0,
  deferred,
  handClock,
  macrotask,
  mark,
  plannedAssemblers,
  recordingStore,
  unitOfDb,
  unitState,
  waiting,
} from './helpers/rfc633ProjectionFixtures'
import { factsOf, unitOf } from './helpers/rfc630ProcessBuilders'

const NOW = T0 + 30 * DAY_MS

const started: ObservationJob[] = []
afterEach(async () => {
  for (const job of started.splice(0)) await job.stop()
})

const task = (taskId: string, over: Partial<ProcessTaskUnitRow> = {}) => ({
  kind: 'workflow' as const,
  row: taskUnit({ taskId, startedAt: NOW - HOUR_MS, finishedAt: null, ...over }),
})

/** A projector that only records what it was handed (and can be held at a gate). */
function recordingProjector(hold?: () => Promise<void>) {
  const slices: ClaimedUnit[][] = []
  const projector = {
    async project(claimed: readonly ClaimedUnit[]) {
      slices.push([...claimed])
      await hold?.()
      return { changedScopes: new Set<string>(), written: 0, failed: 0, marks: [] }
    },
  } as Projector
  return { projector, slices }
}

function jobsWorld(
  harness: ProviderHarness,
  seed: Partial<FakeProcessData> = {},
  over: {
    readonly projector?: Projector
    readonly budget?: DrainBudget
    readonly flushHints?: () => Promise<void>
    readonly jobFrames?: Parameters<typeof createProjectionJobs>[0]['jobFrames']
    readonly at?: number
  } = {},
) {
  const fake = fakeProcessSources(seed)
  const counts = { running: 0, active: 0 }
  const sources = {
    ...fake.sources,
    tasks: {
      ...fake.sources.tasks,
      async runningTaskIds(limit: number) {
        counts.running++
        return await fake.sources.tasks.runningTaskIds(limit)
      },
    },
    employees: {
      ...fake.sources.employees,
      async activeCaseIds(limit: number) {
        counts.active++
        return await fake.sources.employees.activeCaseIds(limit)
      },
    },
  }
  const recording = recordingStore(createProjectionStore(harness.db))
  const clock = handClock(over.at ?? NOW)
  const frames = createFrameHub()
  const received: { frame: ObservationWsMessage; watchers: readonly string[] | undefined }[] = []
  frames.subscribe((frame, audience) => {
    received.push({ frame, watchers: audience.jobWatchers })
  })
  const reported: unknown[] = []
  const planned = plannedAssemblers()
  const projector =
    over.projector ??
    createProjector({
      sources,
      store: recording.store,
      assemblers: planned.assemblers,
      clock: clock.now,
    })
  const marks = createMarkCommands({
    sources,
    store: recording.store,
    clock: clock.now,
    wake: () => jobs.wake(),
  })
  const jobs = createProjectionJobs({
    sources,
    store: recording.store,
    projector,
    marks,
    frames,
    flushHints: over.flushHints ?? (async () => {}),
    clock: clock.now,
    owner: 'instance-1',
    budget: over.budget ?? PROJECTION_BUDGETS['read-committed'],
    report: (error) => void reported.push(error),
    ...(over.jobFrames === undefined ? {} : { jobFrames: over.jobFrames }),
  })
  const [drain, backfill, retention] = jobs.executionJobs as readonly [
    ObservationJob,
    ObservationJob,
    ObservationJob,
  ]
  const [hintMerger, poller] = jobs.instanceJobs as readonly [ObservationJob, ObservationJob]
  const start = (job: ObservationJob) => {
    started.push(job)
    job.start()
  }
  /** Completed idle slices of the drain loop (each records the drain time). */
  const idleSlices = () =>
    recording.calls.filter(
      (call) =>
        call.method === 'setState' &&
        call.args[0] === PROJECTION_STATE_KEYS.drainedAt &&
        call.settled,
    ).length
  async function nextIdle(wake: boolean) {
    const before = idleSlices()
    if (wake) drain.wake?.()
    await eventually(
      async () => idleSlices(),
      (count) => count > before,
      { what: 'an idle slice' },
    )
  }
  return {
    ...fake,
    sources,
    counts,
    recording,
    store: recording.store,
    clock,
    received,
    reported,
    planned,
    jobs,
    drain,
    backfill,
    retention,
    hintMerger,
    poller,
    start,
    nextIdle,
  }
}

/** Every waiting mark projected, as a drain loop would leave them. */
async function settleAll(db: PersistenceDb): Promise<void> {
  const u = tablesOf(db).observationUnits
  await db.update(u).set({
    projectedSeq: sql`${u.dirtySeq}`,
    dirtyReason: null,
    dirtyFirstAt: null,
    claimedBy: null,
    claimedUntil: null,
  })
}

const reasonOf = async (db: PersistenceDb, unitId: string) =>
  (await unitState(db, unitId))?.dirtyReason ?? null

describeEachProvider('RFC-633 projection jobs — the drain loop', (harness) => {
  test('at start: ended since the last drain and not yet terminal → transition; interrupted of any age → review; waiting marks keep theirs', async () => {
    const drainedAt = NOW - HOUR_MS
    const { projector } = recordingProjector()
    const w = jobsWorld(
      harness,
      {
        tasks: [
          task('ended-since', { status: 'done', finishedAt: drainedAt + 10 * MINUTE }),
          task('interrupted-at-restart', {
            status: 'interrupted',
            finishedAt: drainedAt + 20 * MINUTE,
          }),
          task('ended-before', { status: 'done', finishedAt: drainedAt - 10 * MINUTE }),
          task('running', { status: 'running' }),
          task('queued', { status: 'pending' }),
          task('in-review', { status: 'awaiting_review' }),
          task('waiting-person', { status: 'awaiting_human' }),
          task('old-interrupted', { status: 'interrupted', finishedAt: drainedAt - 30 * DAY_MS }),
        ],
        cases: [
          { row: caseRow({ caseId: 'case-active', state: 'active' }) },
          { row: caseRow({ caseId: 'case-blocked', state: 'blocked' }) },
          {
            row: caseRow({
              caseId: 'case-ended-since',
              state: 'terminal',
              terminalAt: drainedAt + 5 * MINUTE,
            }),
          },
          {
            row: caseRow({
              caseId: 'case-ended-before',
              state: 'terminal',
              terminalAt: drainedAt - HOUR_MS,
            }),
          },
        ],
      },
      { projector },
    )
    await w.store.setState(PROJECTION_STATE_KEYS.drainedAt, drainedAt, drainedAt)
    // A mark that was waiting when the daemon stopped.
    await w.store.mark([mark('waiting-before', 'live')], drainedAt)
    await w.store.mark([mark('old-interrupted', 'live')], drainedAt)

    w.start(w.drain)
    await w.nextIdle(false)
    const reasons: Record<string, string | null> = {}
    for (const id of [
      'ended-since',
      'interrupted-at-restart',
      'ended-before',
      'running',
      'queued',
      'in-review',
      'waiting-person',
      'old-interrupted',
      'case-active',
      'case-blocked',
      'case-ended-since',
      'case-ended-before',
      'waiting-before',
    ])
      reasons[id] = await reasonOf(harness.db, id)
    expect(reasons).toEqual({
      'ended-since': 'transition',
      'interrupted-at-restart': 'transition',
      'ended-before': null,
      running: 'transition',
      queued: 'transition',
      'in-review': 'transition',
      'waiting-person': 'transition',
      // An old interrupted unit is behind live work — but a mark that waited keeps its urgency.
      'old-interrupted': 'live',
      'case-active': 'transition',
      'case-blocked': 'transition',
      'case-ended-since': 'transition',
      'case-ended-before': null,
      'waiting-before': 'live',
    })
    expect((await unitOfDb(harness.db, 'case-active')).unitKind).toBe('case')
    expect(w.reported).toEqual([])
  }, 30_000)

  test('an old interrupted unit alone is marked for review; the first start has no "ended since"', async () => {
    const { projector } = recordingProjector()
    const w = jobsWorld(
      harness,
      {
        tasks: [
          task('ended-recently', { status: 'done', finishedAt: NOW - MINUTE }),
          task('old-interrupted', { status: 'interrupted', finishedAt: NOW - 90 * DAY_MS }),
          task('running', { status: 'running' }),
        ],
      },
      { projector },
    )
    w.start(w.drain)
    await w.nextIdle(false)
    expect(await reasonOf(harness.db, 'ended-recently')).toBeNull()
    expect(await reasonOf(harness.db, 'old-interrupted')).toBe('review')
    expect(await reasonOf(harness.db, 'running')).toBe('transition')
  }, 30_000)

  test('the sweep marks running tasks and active cases every 60 seconds', async () => {
    const { projector } = recordingProjector()
    const w = jobsWorld(
      harness,
      {
        tasks: [
          task('running', { status: 'running' }),
          task('done', { status: 'done', finishedAt: NOW - 2 * DAY_MS }),
        ],
        cases: [{ row: caseRow({ caseId: 'case-active', state: 'active' }) }],
      },
      { projector },
    )
    w.start(w.drain)
    await w.nextIdle(false)
    expect(w.counts).toEqual({ running: 1, active: 1 })
    const firstSeq = (await unitOfDb(harness.db, 'running')).dirtySeq

    w.clock.advance(30 * SECOND)
    await w.nextIdle(true)
    expect(w.counts).toEqual({ running: 1, active: 1 })

    w.clock.advance(30 * SECOND)
    await w.nextIdle(true)
    expect(w.counts).toEqual({ running: 2, active: 2 })
    expect((await unitOfDb(harness.db, 'running')).dirtySeq).toBe(firstSeq + 1)
    expect((await unitOfDb(harness.db, 'case-active')).dirtySeq).toBeGreaterThan(1)
    expect(await unitState(harness.db, 'done')).toBeNull()
  }, 30_000)

  test('the age review marks units whose terminal moment turned an hour or a day old, minute by minute', async () => {
    const reviewedTo = NOW - MINUTE
    const { projector } = recordingProjector()
    const w = jobsWorld(
      harness,
      {
        tasks: [
          task('hour-old', { status: 'done', finishedAt: reviewedTo - HOUR_MS + 10 * SECOND }),
          task('day-old', { status: 'failed', finishedAt: reviewedTo - DAY_MS + 30 * SECOND }),
          task('two-hours-old', { status: 'done', finishedAt: reviewedTo - 2 * HOUR_MS }),
          task('later', { status: 'canceled', finishedAt: NOW - HOUR_MS + 20 * SECOND }),
        ],
        cases: [
          {
            row: caseRow({
              caseId: 'case-hour-old',
              state: 'terminal',
              terminalAt: reviewedTo - HOUR_MS + 5 * SECOND,
            }),
          },
        ],
      },
      { projector },
    )
    await w.store.setState(PROJECTION_STATE_KEYS.reviewedTo, reviewedTo, reviewedTo)
    w.start(w.drain)
    await w.nextIdle(false)
    expect({
      hour: await reasonOf(harness.db, 'hour-old'),
      day: await reasonOf(harness.db, 'day-old'),
      twoHours: await reasonOf(harness.db, 'two-hours-old'),
      later: await reasonOf(harness.db, 'later'),
      case: await reasonOf(harness.db, 'case-hour-old'),
    }).toEqual({ hour: 'review', day: 'review', twoHours: null, later: null, case: 'review' })
    expect(await w.store.state<number>(PROJECTION_STATE_KEYS.reviewedTo)).toBe(NOW)

    // Less than a minute later: nothing new is reviewed.
    w.clock.advance(30 * SECOND)
    await w.nextIdle(true)
    expect(await reasonOf(harness.db, 'later')).toBeNull()

    w.clock.advance(30 * SECOND)
    await w.nextIdle(true)
    expect(await reasonOf(harness.db, 'later')).toBe('review')
    expect(await w.store.state<number>(PROJECTION_STATE_KEYS.reviewedTo)).toBe(NOW + MINUTE)
  }, 30_000)

  test('an empty claim records the drain time; "every unfinished unit projected" is set once no live mark is left, never cleared', async () => {
    const gate = deferred()
    let calls = 0
    const { projector, slices } = recordingProjector(async () => {
      if (calls++ === 0) await gate.promise
      await settleAll(harness.db)
    })
    const w = jobsWorld(harness, { tasks: [task('running', { status: 'running' })] }, { projector })
    w.start(w.drain)
    await eventually(
      async () => slices.length,
      (count) => count > 0,
      { what: 'the first slice' },
    )
    expect(slices[0]!.map((unit) => [unit.unitId, unit.reason])).toEqual([
      ['running', 'transition'],
    ])
    // The unfinished unit is in the slice, not projected yet.
    expect(await w.store.state(PROJECTION_STATE_KEYS.unfinishedProjected)).toBeNull()
    expect(await w.store.state(PROJECTION_STATE_KEYS.drainedAt)).toBeNull()
    gate.resolve()
    await w.nextIdle(false)
    expect(await w.store.state(PROJECTION_STATE_KEYS.unfinishedProjected)).toBe(true)
    expect(await w.store.state(PROJECTION_STATE_KEYS.drainedAt)).toBe(NOW)

    await w.store.mark([mark('another', 'transition')], NOW)
    await w.nextIdle(true)
    expect(slices.some((slice) => slice.some((unit) => unit.unitId === 'another'))).toBe(true)
    expect(await w.store.state(PROJECTION_STATE_KEYS.unfinishedProjected)).toBe(true)
  }, 30_000)

  test('RFC-633 P1-7: unfinishedProjected stays null while a live mark remains unsettled (throttled or failed write)', async () => {
    const { projector } = recordingProjector()
    const w = jobsWorld(
      harness,
      { tasks: [task('still-dirty', { status: 'running' })] },
      { projector },
    )
    w.start(w.drain)
    await w.nextIdle(false)
    // Because the fake projector never cleared `dirty_seq > projected_seq`, the live mark is
    // still pending under lease, so `unfinishedProjected` MUST NOT be declared true prematurely.
    expect(await w.store.state(PROJECTION_STATE_KEYS.unfinishedProjected)).toBeNull()
    await settleAll(harness.db)
    await w.nextIdle(true)
    expect(await w.store.state(PROJECTION_STATE_KEYS.unfinishedProjected)).toBe(true)
  }, 30_000)

  test('a slice moves the versions of the scopes it changed, with one frame, and writes the marks it found', async () => {
    const w = jobsWorld(harness, {
      tasks: [task('unit', { status: 'done', finishedAt: NOW - MINUTE })],
      hostTasks: [
        { roundId: 'round-1', taskId: 'host', caseId: 'case-1', startedAt: NOW - HOUR_MS },
      ],
      // Ended before this start: only the host task's mark brings it to the loop.
      cases: [
        {
          row: caseRow({
            caseId: 'case-1',
            createdAt: NOW - HOUR_MS,
            state: 'terminal',
            terminalAt: NOW - MINUTE,
          }),
        },
      ],
    })
    w.planned.plans.set('unit', {
      facts: factsOf({
        unit: unitOf({
          id: 'unit',
          taskId: 'unit',
          startedAt: NOW - HOUR_MS,
          endedAt: NOW - MINUTE,
        }),
      }),
    })
    w.planned.plans.set('case-1', {
      facts: factsOf({
        unit: unitOf({
          id: 'case-1',
          taskId: null,
          type: 'digital-employee',
          subjectId: 'emp-1',
          startedAt: NOW - HOUR_MS,
          endedAt: NOW - MINUTE,
        }),
        usageTaskIds: ['host'],
      }),
    })
    await w.store.mark([mark('unit', 'transition'), mark('host', 'live')], NOW)
    w.start(w.drain)
    // The host's case is projected in a later slice of its own; wait for its scope version bump too.
    await eventually(
      async () => ({
        state: (await unitState(harness.db, 'case-1'))?.rowState ?? null,
        version: (await w.store.versions()).get('capability:digital-employee:emp-1') ?? 0,
      }),
      (seen) => seen.state === 'projected' && seen.version >= 1,
      { what: 'the host task’s case projected and its scope version bumped' },
    )
    const changed = w.received.filter((item) => item.frame.type === 'observation.changed')
    const first = changed[0]!.frame as Extract<
      ObservationWsMessage,
      { type: 'observation.changed' }
    >
    expect(Object.fromEntries(first.changed.map((item) => [item.scope, item.version]))).toEqual({
      all: 1,
      'type:workflow': 1,
      'capability:workflow:wf-1': 1,
    })
    expect(Object.fromEntries(await w.store.versions())).toMatchObject({
      'capability:workflow:wf-1': 1,
      'capability:digital-employee:emp-1': 1,
    })
    expect((await unitOfDb(harness.db, 'host')).rowState).toBe('non-unit')
    expect(w.reported).toEqual([])
  }, 30_000)

  test('a failing slice is reported and the loop goes on', async () => {
    const { projector } = recordingProjector()
    const w = jobsWorld(harness, {}, { projector })
    w.recording.failNext('claim', new Error('claim failed'))
    w.start(w.drain)
    await eventually(
      async () => w.reported.length,
      (count) => count > 0,
      { what: 'the reported failure' },
    )
    expect(String(w.reported[0])).toContain('claim failed')
    await w.nextIdle(true)
    expect(await w.store.state(PROJECTION_STATE_KEYS.drainedAt)).toBe(NOW)
  }, 30_000)

  test('stop waits for the slice in progress; no other starts', async () => {
    const gate = deferred()
    const { projector, slices } = recordingProjector(() => gate.promise)
    const w = jobsWorld(harness, {}, { projector })
    await w.store.mark([mark('u', 'transition')], NOW)
    w.start(w.drain)
    await eventually(
      async () => slices.length,
      (count) => count > 0,
      { what: 'a slice in progress' },
    )
    const claims = w.recording.count('claim')
    let stopped = false
    const stopping = w.drain.stop().then(() => {
      stopped = true
    })
    await macrotask()
    expect(stopped).toBe(false)
    gate.resolve()
    await stopping
    expect(w.recording.count('claim')).toBe(claims)
  }, 30_000)

  test('each slice keeps a share for the background marks; the budgets of the two engines', async () => {
    expect(PROJECTION_BUDGETS['read-committed']).toEqual({
      sliceMs: 500,
      backgroundShare: 0.25,
      writeDuty: 0.6,
      maxBatch: 200,
      concurrency: 2,
      yieldBetweenUnits: false,
    })
    expect(PROJECTION_BUDGETS.exclusive).toEqual({
      sliceMs: 50,
      backgroundShare: 0.1,
      writeDuty: 0.25,
      maxBatch: 10,
      concurrency: 1,
      yieldBetweenUnits: true,
    })
    const { projector } = recordingProjector()
    const w = jobsWorld(harness, {}, { projector })
    w.start(w.drain)
    await w.nextIdle(false)
    const input = w.recording.calls.find((call) => call.method === 'claim')!.args[0] as {
      live: number
      background: number
      throttleMs: number
      owner: string
    }
    expect(input.background).toBeGreaterThanOrEqual(1)
    expect(input.background / (input.live + input.background)).toBeGreaterThanOrEqual(0.25)
    expect(input.throttleMs).toBe(2_000)
    expect(input.owner).toBe('instance-1')
    expect(w.jobs.executionJobs.map((job) => job.id)).toEqual([
      'observation-projection',
      'observation-backfill',
      'observation-retention',
    ])
    expect(w.jobs.instanceJobs.map((job) => job.id)).toEqual([
      'observation-hint-merger',
      'observation-version-poller',
    ])
  }, 30_000)

  test('the hint merger writes the merged hints every 100 ms', async () => {
    let flushes = 0
    const w = jobsWorld(harness, {}, { flushHints: async () => void flushes++ })
    w.start(w.hintMerger)
    await eventually(
      async () => flushes,
      (count) => count >= 3,
      { what: 'three flushes' },
    )
    await w.hintMerger.stop()
    const after = flushes
    await new Promise((resolve) => setTimeout(resolve, 250))
    expect(flushes).toBe(after)
  }, 30_000)
})

describeEachProvider('RFC-633 projection jobs — the history backfill', (harness) => {
  const PAGE = 500
  /** Units i = 0 (newest) … n − 1, a minute apart; case ids sort like ULIDs, newest highest. */
  const taskId = (index: number) => `task-${String(index).padStart(4, '0')}`
  const caseId = (index: number) => `case-${String(9_000 - index).padStart(4, '0')}`
  const startOf = (index: number) => NOW - (index + 1) * MINUTE

  function backfillWorld(tasks: number, cases: number) {
    return jobsWorld(harness, {
      tasks: [
        ...Array.from({ length: tasks }, (_, index) =>
          task(taskId(index), {
            status: 'done',
            startedAt: startOf(index),
            finishedAt: startOf(index) + SECOND,
          }),
        ),
        // Started before the retention period: never part of the backfill.
        task('ancient', {
          status: 'done',
          startedAt: NOW - 400 * DAY_MS,
          finishedAt: NOW - 400 * DAY_MS,
        }),
      ],
      cases: Array.from({ length: cases }, (_, index) => ({
        row: caseRow({
          caseId: caseId(index),
          createdAt: startOf(index),
          state: 'terminal',
          terminalAt: startOf(index),
        }),
      })),
    })
  }

  const stateOf = async (w: ReturnType<typeof backfillWorld>) =>
    await w.store.state<{ coveredFrom: number; taskDone: boolean; caseDone: boolean }>(
      PROJECTION_STATE_KEYS.backfill,
    )

  test('newest first, page by page; coverage moves back only over projected pages; a restart goes on from the cursor', async () => {
    const first = backfillWorld(PAGE + 1, PAGE + 1)
    first.start(first.backfill)
    await eventually(
      async () => await stateOf(first),
      (state) => state !== null,
      { what: 'the first page', timeoutMs: 20_000 },
    )
    expect(await stateOf(first)).toMatchObject({
      coveredFrom: NOW,
      taskDone: false,
      caseDone: false,
    })
    expect(await reasonOf(harness.db, taskId(0))).toBe('backfill')
    expect(await reasonOf(harness.db, taskId(PAGE - 1))).toBe('backfill')
    expect(await unitState(harness.db, taskId(PAGE))).toBeNull()
    expect(await reasonOf(harness.db, caseId(PAGE - 1))).toBe('backfill')
    expect((await unitOfDb(harness.db, caseId(0))).unitKind).toBe('case')
    expect(await unitState(harness.db, caseId(PAGE))).toBeNull()
    expect(first.received.map((item) => item.frame)).toContainEqual({
      type: 'observation.backfill',
      done: 0,
      total: PROJECTION_RETENTION_MS,
      coveredFrom: NOW,
    })

    // While the page waits for projection the cursor does not move.
    const checks = first.recording.settled('backlog')
    first.backfill.wake?.()
    await eventually(
      async () => first.recording.settled('backlog'),
      (count) => count > checks,
      {
        what: 'a tick that finds the page still waiting',
        timeoutMs: 20_000,
      },
    )
    await macrotask()
    expect(await unitState(harness.db, taskId(PAGE))).toBeNull()
    expect((await stateOf(first))?.coveredFrom).toBe(NOW)

    // The daemon restarts; meanwhile the page was projected.
    await first.backfill.stop()
    await settleAll(harness.db)
    const second = backfillWorld(PAGE + 1, PAGE + 1)
    second.start(second.backfill)
    await eventually(
      async () => await stateOf(second),
      (state) => state?.taskDone === true && state.caseDone === true,
      { what: 'the second page', timeoutMs: 20_000 },
    )
    // The coverage is the later of the two edges: the 500th task's start (cases allow a second of skew).
    expect((await stateOf(second))?.coveredFrom).toBe(startOf(PAGE - 1))
    expect(await reasonOf(harness.db, taskId(PAGE))).toBe('backfill')
    expect(await reasonOf(harness.db, caseId(PAGE))).toBe('backfill')
    // The first page is not marked again.
    expect(waiting(await unitOfDb(harness.db, taskId(0)))).toBe(false)
    expect(await unitState(harness.db, 'ancient')).toBeNull()

    await settleAll(harness.db)
    await eventually(
      async () => await coverageOf(second.store, second.clock.now()),
      (coverage) => coverage.complete,
      {
        what: 'complete coverage',
        timeoutMs: 20_000,
      },
    )
    const coverage = await coverageOf(second.store, second.clock.now())
    expect(coverage).toMatchObject({
      complete: true,
      coveredFrom: NOW - PROJECTION_RETENTION_MS,
      backfill: { done: PROJECTION_RETENTION_MS, total: PROJECTION_RETENTION_MS },
    })
  }, 60_000)

  // Design §6: each interface gives numbers only inside the coverage, and the coverage only moves
  // back over pages whose marks are projected — so the last pages count only once they are too.
  test('the coverage is not complete while the last page still waits for projection', async () => {
    const w = backfillWorld(3, 2)
    w.start(w.backfill)
    // The tick that marked the only page has finished (its state is written).
    await eventually(
      async () => await stateOf(w),
      (state) => state !== null,
      {
        what: 'the only page marked',
        timeoutMs: 20_000,
      },
    )
    expect(await reasonOf(harness.db, taskId(2))).toBe('backfill')
    expect(await reasonOf(harness.db, caseId(1))).toBe('backfill')
    const pending = await coverageOf(w.store, NOW)
    expect(pending.complete).toBe(false)
    expect(pending.coveredFrom === null || pending.coveredFrom > startOf(0)).toBe(true)

    await settleAll(harness.db)
    w.backfill.wake?.()
    await eventually(
      async () => await coverageOf(w.store, NOW),
      (coverage) => coverage.complete,
      {
        what: 'complete coverage once projected',
        timeoutMs: 20_000,
      },
    )
    expect((await coverageOf(w.store, NOW)).coveredFrom).toBe(NOW - PROJECTION_RETENTION_MS)
  }, 60_000)
})

describeEachProvider('RFC-633 projection jobs — retention', (harness) => {
  test('once a day, in chunks, remembering when it ran', async () => {
    const w = jobsWorld(harness)
    const purges: { floor: number; now: number; limit: number }[] = []
    const removed = [1_000, 3, 0]
    w.recording.replace('purge', async (...args: unknown[]) => {
      purges.push(args[0] as { floor: number; now: number; limit: number })
      return removed.shift() ?? 0
    })
    w.start(w.retention)
    await eventually(
      async () => await w.store.state<number>(PROJECTION_STATE_KEYS.retentionRanAt),
      (at) => at === NOW,
      { what: 'the first retention run' },
    )
    expect(purges).toEqual([
      { floor: NOW - PROJECTION_RETENTION_MS, now: NOW, limit: 1_000 },
      { floor: NOW - PROJECTION_RETENTION_MS, now: NOW, limit: 1_000 },
    ])

    // An hour later the day is not over: nothing runs.
    w.clock.advance(HOUR_MS)
    const reads = w.recording.settled('state')
    w.retention.wake?.()
    await eventually(
      async () => w.recording.settled('state'),
      (count) => count > reads,
      { what: 'an hourly tick' },
    )
    await macrotask()
    expect(purges).toHaveLength(2)

    w.clock.advance(DAY_MS)
    w.retention.wake?.()
    await eventually(
      async () => purges.length,
      (count) => count === 3,
      { what: 'the next day’s run' },
    )
    await eventually(
      async () => await w.store.state<number>(PROJECTION_STATE_KEYS.retentionRanAt),
      (at) => at === NOW + HOUR_MS + DAY_MS,
      { what: 'the run remembered' },
    )
  }, 30_000)
})

describeEachProvider(
  'RFC-633 projection jobs — the version poller (/ws/observation frames)',
  (harness) => {
    const changedFrames = (w: ReturnType<typeof jobsWorld>) =>
      w.received
        .map((item) => item.frame)
        .filter(
          (frame): frame is Extract<ObservationWsMessage, { type: 'observation.changed' }> =>
            frame.type === 'observation.changed',
        )
        .map((frame) => Object.fromEntries(frame.changed.map((item) => [item.scope, item.version])))

    test('each moved version is sent once', async () => {
      const w = jobsWorld(harness)
      await w.store.bumpVersions(new Set(['all', 'type:workflow']), NOW)
      w.start(w.poller)
      await eventually(
        async () => changedFrames(w),
        (frames) => frames.length === 1,
        { what: 'the first frame' },
      )
      expect(changedFrames(w)).toEqual([{ all: 1, 'type:workflow': 1 }])

      await w.store.bumpVersions(new Set(['all']), NOW)
      w.poller.wake?.()
      await eventually(
        async () => changedFrames(w),
        (frames) => frames.length === 2,
        { what: 'the moved version' },
      )
      expect(changedFrames(w)[1]).toEqual({ all: 2 })

      // A poll with nothing moved sends nothing: the next frame is the next move alone.
      w.poller.wake?.()
      await macrotask()
      await w.store.bumpVersions(new Set(['type:agent']), NOW)
      w.poller.wake?.()
      await eventually(
        async () => changedFrames(w),
        (frames) => frames.length === 3,
        { what: 'the barrier frame' },
      )
      expect(changedFrames(w)[2]).toEqual({ 'type:agent': 1 })
    }, 30_000)

    test('a job’s frames go to its watchers only', async () => {
      const asked: number[] = []
      const jobFrame: ObservationWsMessage = {
        type: 'observation.job',
        id: 'job-1',
        state: 'running',
        done: 1,
        total: 2,
        step: 'actual',
      }
      const w = jobsWorld(
        harness,
        {},
        {
          jobFrames: async (since) => {
            asked.push(since)
            return asked.length === 1 ? [{ frame: jobFrame, watchers: ['alice', 'bob'] }] : []
          },
        },
      )
      w.start(w.poller)
      await eventually(
        async () => asked.length,
        (count) => count >= 2 || w.received.some((item) => item.frame.type === 'observation.job'),
        {
          what: 'the job frame',
        },
      )
      const sent = w.received.filter((item) => item.frame.type === 'observation.job')
      expect(sent).toEqual([{ frame: jobFrame, watchers: ['alice', 'bob'] }])
      // Every other frame goes to everyone.
      expect(
        w.received
          .filter((item) => item.frame.type !== 'observation.job')
          .every((item) => item.watchers === undefined),
      ).toBe(true)
      expect(asked[0]).toBe(0)
    }, 30_000)

    test('the lag every five seconds when it changed; the backfill while it runs and once when complete', async () => {
      const w = jobsWorld(harness)
      const framesOf = (type: string) =>
        w.received.map((item) => item.frame).filter((frame) => frame.type === type)
      w.start(w.poller)
      // The first poll sends the lag, then the backfill's progress.
      await eventually(
        async () => framesOf('observation.backfill'),
        (frames) => frames.length === 1,
        { what: 'the first lag and backfill' },
      )
      expect(framesOf('observation.lag')).toEqual([{ type: 'observation.lag', lagMs: 0 }])
      expect(framesOf('observation.backfill')).toEqual([
        {
          type: 'observation.backfill',
          done: 0,
          total: PROJECTION_RETENTION_MS,
          coveredFrom: null,
        },
      ])

      // A live mark twelve seconds old: sent at the next five-second poll, not before.
      await w.store.mark([mark('u', 'live')], NOW - 12 * SECOND)
      w.clock.advance(SECOND)
      w.poller.wake?.()
      await macrotask()
      w.clock.advance(4 * SECOND)
      w.poller.wake?.()
      await eventually(
        async () => framesOf('observation.lag'),
        (frames) => frames.length === 2,
        { what: 'the lag' },
      )
      expect(framesOf('observation.lag')[1]).toEqual({
        type: 'observation.lag',
        lagMs: 17 * SECOND,
      })

      // Caught up: 0 once, then nothing while it stays 0.
      await settleAll(harness.db)
      w.clock.advance(5 * SECOND)
      w.poller.wake?.()
      await eventually(
        async () => framesOf('observation.lag'),
        (frames) => frames.length === 3,
        { what: 'caught up' },
      )
      expect(framesOf('observation.lag')[2]).toEqual({ type: 'observation.lag', lagMs: 0 })

      await w.store.setState(
        PROJECTION_STATE_KEYS.backfill,
        { coveredFrom: NOW - DAY_MS, taskDone: false, caseDone: false },
        NOW,
      )
      w.clock.advance(5 * SECOND)
      w.poller.wake?.()
      await eventually(
        async () => framesOf('observation.backfill'),
        (frames) => frames.length === 2,
        { what: 'progress' },
      )
      expect(framesOf('observation.backfill')[1]).toEqual({
        type: 'observation.backfill',
        done: w.clock.now() - (NOW - DAY_MS),
        total: PROJECTION_RETENTION_MS,
        coveredFrom: NOW - DAY_MS,
      })

      await w.store.setState(
        PROJECTION_STATE_KEYS.backfill,
        { coveredFrom: NOW - DAY_MS, taskDone: true, caseDone: true },
        NOW,
      )
      w.clock.advance(5 * SECOND)
      w.poller.wake?.()
      await eventually(
        async () => framesOf('observation.backfill'),
        (frames) => frames.length === 3,
        { what: 'complete' },
      )
      expect(framesOf('observation.backfill')[2]).toEqual({
        type: 'observation.backfill',
        done: PROJECTION_RETENTION_MS,
        total: PROJECTION_RETENTION_MS,
        coveredFrom: w.clock.now() - PROJECTION_RETENTION_MS,
      })
      // Complete is said once; the lag frames stay as they were (still 0).
      const backfills = framesOf('observation.backfill').length
      w.clock.advance(5 * SECOND)
      w.poller.wake?.()
      await w.store.bumpVersions(new Set(['type:workgroup']), NOW)
      w.clock.advance(SECOND)
      w.poller.wake?.()
      await eventually(
        async () => w.received.filter((item) => item.frame.type === 'observation.changed').length,
        (count) => count >= 1,
        { what: 'the barrier frame' },
      )
      expect(framesOf('observation.backfill')).toHaveLength(backfills)
      expect(framesOf('observation.lag')).toHaveLength(3)
    }, 30_000)
  },
)

describeEachProvider('RFC-633 projection jobs — coverage', (harness) => {
  test('no backfill yet, a backfill under way, a complete one; the live lag; units given up; unfinished units projected', async () => {
    const store = createProjectionStore(harness.db)
    expect(await coverageOf(store, NOW)).toEqual({
      coveredFrom: null,
      complete: false,
      backfill: { done: 0, total: PROJECTION_RETENTION_MS },
      lagMs: null,
      failedUnits: 0,
      unfinishedProjected: false,
    })
    await store.setState(
      PROJECTION_STATE_KEYS.backfill,
      { coveredFrom: NOW - 10 * DAY_MS, taskDone: true, caseDone: false },
      NOW,
    )
    await store.setState(PROJECTION_STATE_KEYS.unfinishedProjected, true, NOW)
    await store.mark([mark('u', 'transition')], NOW - 40 * SECOND)
    await store.mark([mark('b', 'backfill')], NOW - 400 * SECOND)
    expect(await coverageOf(store, NOW)).toEqual({
      coveredFrom: NOW - 10 * DAY_MS,
      complete: false,
      backfill: { done: 10 * DAY_MS, total: PROJECTION_RETENTION_MS },
      lagMs: 40 * SECOND,
      failedUnits: 0,
      unfinishedProjected: true,
    })
    await store.setState(
      PROJECTION_STATE_KEYS.backfill,
      { coveredFrom: NOW - 10 * DAY_MS, taskDone: true, caseDone: true, complete: false },
      NOW,
    )
    expect((await coverageOf(store, NOW)).complete).toBe(false)
    await store.setState(
      PROJECTION_STATE_KEYS.backfill,
      { coveredFrom: NOW - 10 * DAY_MS, taskDone: true, caseDone: true, complete: true },
      NOW,
    )
    expect(await coverageOf(store, NOW)).toMatchObject({
      coveredFrom: NOW - PROJECTION_RETENTION_MS,
      complete: true,
      backfill: { done: PROJECTION_RETENTION_MS, total: PROJECTION_RETENTION_MS },
    })
  })
})
