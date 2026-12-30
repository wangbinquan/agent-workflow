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
//
// Takeover review (2026-12-02) — found in the first implementation, each locked below:
//   - "every unfinished unit projected" waited for a moment with no live mark at all, which a busy
//     installation never has: "当前" stayed closed after an upgrade. It is about the units that
//     were waiting when the loop started;
//   - a slice that failed as a whole kept its units claimed for the whole lease (two minutes);
//   - the 60-second sweep read the first 5,000 running tasks only;
//   - a failed unit was tried again "daily" by a check that ran daily: up to two days;
//   - the backfill's progress was the share of the 366-day retention period, so an installation
//     with a month of history showed 8% and then jumped to done;
//   - `observation.changed` was sent as often as versions moved (design §10: once a second), and
//     the instance that projects sent every version twice (its own frame, then its poller's);
//   - an idle loop wrote the drain time every second.
//
// RFC-747 (gate, P-1 and P-3): a part of a job that is tried less often than its rounds come and fails every time was never
// told, because the rounds in between cleared its count. The sweep, the backfill's page and the poller's lag each have a case.
import { recordRounds, uncheckedRounds } from './helpers/jobOutcomes'
import { afterEach, describe, expect, test } from 'bun:test'
import { sql } from 'drizzle-orm'

import type { ObservationWsMessage } from '@agent-workflow/shared'
import {
  CHANGED_FRAME_INTERVAL_MS,
  PROJECTION_BUDGETS,
  PROJECTION_RETENTION_MS,
  PROJECTION_STATE_KEYS,
  backfillProgressOf,
  coverageOf,
  createFrameHub,
  createProjectionJobs,
  type DrainBudget,
} from '@/modules/run-observability/application/projection/jobs'
import { createMarkCommands } from '@/modules/run-observability/application/projection/marks'
import type {
  ObservationJob,
  ObservationJobId,
} from '@/modules/run-observability/application/projection/participants'
import type { ClaimedUnit } from '@/modules/run-observability/application/projection/ports'
import {
  createProjector,
  type Projector,
} from '@/modules/run-observability/application/projection/projector'
import { createObservationProjection } from '@/modules/run-observability/application/projection/projection'
import { createProjectionStore } from '@/modules/run-observability/infrastructure/projection/projectionStore'
import { DAEMON_CADENCE } from '@/platform/background/daemonCadence'
import { createProcessTaskFacts } from '@/modules/task-execution/composition/processFacts'
import type { ProcessTaskUnitRow } from '@/platform/contracts/processFacts'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { openApplicationWork } from './helpers/applicationWorkFixture'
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
import { useScopedSpy } from './helpers/scopedSpy'
import { processTaskMembership } from './helpers/taskMembershipFacts'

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
    /** How often the idle loop writes the drain time; every idle slice unless a test says. */
    readonly drainedWriteMs?: number
    /** `observation.changed` at most this often; 0 (every frame at once) unless a test says. */
    readonly changedIntervalMs?: number
  } = {},
) {
  const fake = fakeProcessSources(seed)
  const counts = { running: 0, active: 0 }
  const sources = {
    ...fake.sources,
    tasks: {
      ...fake.sources.tasks,
      async runningTaskIds(limit: number, after: string | null = null) {
        counts.running++
        return await fake.sources.tasks.runningTaskIds(limit, after)
      },
    },
    employees: {
      ...fake.sources.employees,
      async activeCaseIds(limit: number, after: string | null = null) {
        counts.active++
        return await fake.sources.employees.activeCaseIds(limit, after)
      },
    },
  }
  const recording = recordingStore(createProjectionStore(harness.db))
  /** Where in `recording.calls` each look of the lead loop began (it writes the hints first). */
  const looks: number[] = []
  const clock = handClock(over.at ?? NOW)
  const frames = createFrameHub({ changedIntervalMs: over.changedIntervalMs ?? 0 })
  const received: { frame: ObservationWsMessage; watchers: readonly string[] | undefined }[] = []
  frames.subscribe((frame, audience) => {
    received.push({ frame, watchers: audience.jobWatchers })
  })
  const reported: unknown[] = []
  /** What each loop said about its rounds, in the order it was said (RFC-747). */
  const rounds = new Map<ObservationJobId, string[]>()
  const roundsOf = (job: ObservationJobId) => rounds.get(job) ?? []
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
    flushHints: async () => {
      looks.push(recording.calls.length)
      await over.flushHints?.()
    },
    clock: clock.now,
    owner: 'instance-1',
    budget: over.budget ?? PROJECTION_BUDGETS['read-committed'],
    report: (error) => void reported.push(error),
    rounds(job) {
      const recorded = recordRounds()
      rounds.set(job, recorded.reports)
      return recorded
    },
    drainedWriteMs: over.drainedWriteMs ?? 0,
    ...(over.jobFrames === undefined ? {} : { jobFrames: over.jobFrames }),
  })
  const { projection: drain, backfill, retention } = jobs.executionJobs
  const { hintMerger, versionPoller: poller } = jobs.instanceJobs
  const start = (job: ObservationJob) => {
    started.push(job)
    job.start()
  }
  /** What the loop wrote for "every unfinished unit projected", in order. */
  const flagWrites = () =>
    recording.calls
      .filter(
        (call) =>
          call.method === 'setState' && call.args[0] === PROJECTION_STATE_KEYS.unfinishedProjected,
      )
      .map((call) => call.args[1])
  /**
   * Waits until a look of the lead loop that began after this call found nothing to project and is
   * over (it records the drain time last). A look already under way does not count: it may have
   * read the units, or the clock, before the test changed them.
   */
  async function nextIdle(wake: boolean) {
    const seen = looks.length
    const idleSlices = () =>
      looks.length <= seen
        ? 0
        : recording.calls
            .slice(looks[seen]!)
            .filter(
              (call) =>
                call.method === 'setState' &&
                call.args[0] === PROJECTION_STATE_KEYS.drainedAt &&
                call.args[2] === clock.now() &&
                call.settled,
            ).length
    if (wake) drain.wake?.()
    await eventually(
      async () => idleSlices(),
      (count) => count > 0,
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
    roundsOf,
    planned,
    jobs,
    drain,
    backfill,
    retention,
    hintMerger,
    poller,
    start,
    looks,
    flagWrites,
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
    const taken = deferred()
    let calls = 0
    const { projector, slices } = recordingProjector(async () => {
      taken.resolve()
      if (calls++ === 0) await gate.promise
      await settleAll(harness.db)
    })
    // The lead loop does not claim before the other worker has the unit in a slice.
    const w = jobsWorld(
      harness,
      { tasks: [task('running', { status: 'running' })] },
      { projector, flushHints: () => taken.promise },
    )
    try {
      w.start(w.drain)
      await eventually(
        async () => slices.length,
        (count) => count > 0,
        { what: 'the first slice' },
      )
      expect(slices[0]!.map((unit) => [unit.unitId, unit.reason])).toEqual([
        ['running', 'transition'],
      ])
      // The lead loop's second look begins once its first, which claimed nothing, is over.
      w.drain.wake?.()
      await eventually(
        async () => w.looks.length,
        (count) => count >= 2,
        { what: 'a whole look of the lead loop beside the slice' },
      )
      // The unfinished unit is in the slice, not projected yet: neither is said.
      expect(await w.store.state(PROJECTION_STATE_KEYS.unfinishedProjected)).toBeNull()
      expect(await w.store.state(PROJECTION_STATE_KEYS.drainedAt)).toBeNull()
    } finally {
      // Whatever failed above, both loops go on (the stop after the test waits for them).
      taken.resolve()
      gate.resolve()
    }
    await w.nextIdle(false)
    expect(await w.store.state(PROJECTION_STATE_KEYS.drainedAt)).toBe(NOW)
    // The lead loop may have asked for live marks while the other worker's slice was in progress:
    // it then records the drain time first and sets the flag at its next look.
    const flag = await eventually(
      async () => await w.store.state(PROJECTION_STATE_KEYS.unfinishedProjected),
      (value) => value !== null,
      { what: 'the flag' },
    )
    expect(flag).toBe(true)

    await w.store.mark([mark('another', 'transition')], NOW)
    w.drain.wake?.()
    // The look that set the flag may still be recording its drain time: the slice comes first.
    const projected = () => slices.some((slice) => slice.some((unit) => unit.unitId === 'another'))
    await eventually(async () => projected(), Boolean, { what: 'the later mark in a slice' })
    await w.nextIdle(true)
    expect(projected()).toBe(true)
    expect(await w.store.state(PROJECTION_STATE_KEYS.unfinishedProjected)).toBe(true)
    // Not cleared and set again in between either.
    expect(w.flagWrites()).toEqual([true])
  }, 30_000)

  // A look can miss a unit that ends while it is under way, and a crash can lose that unit's hint.
  // The next start marks what ended since the drain time: a later time would pass that unit over.
  test('the drain time is the moment the look began, not the moment it is written', async () => {
    const w = jobsWorld(harness, {}, { flushHints: async () => void w.clock.advance(SECOND) })
    w.start(w.drain)
    const written = () =>
      w.recording.calls.filter(
        (call) => call.method === 'setState' && call.args[0] === PROJECTION_STATE_KEYS.drainedAt,
      )
    await eventually(
      async () => written().length,
      (count) => count > 0,
      { what: 'the drain time of the first look' },
    )
    // The clock moved on inside that look, before it claimed.
    expect(written()[0]!.args[1]).toBe(NOW)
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
    const rounds = w.roundsOf('observation-projection')
    expect(rounds.filter((round) => round !== 'ended')).toEqual(['failed: claim failed'])
    expect(rounds.at(-1)).toBe('ended')
  }, 30_000)

  test('RFC-747: a sweep that keeps failing is counted at every try, and the looks in between do not clear it', async () => {
    const { projector } = recordingProjector()
    const w = jobsWorld(harness, { tasks: [task('running', { status: 'running' })] }, { projector })
    const reads = useScopedSpy()
    reads
      .spy(w.sources.tasks, 'runningTaskIds')
      .mockRejectedValue(new Error('the running tasks cannot be read'))
    const failed = 'failed: the running tasks cannot be read'
    w.start(w.drain)
    await w.nextIdle(false)
    await w.nextIdle(true)
    expect(w.roundsOf('observation-projection')).toEqual([failed])

    w.clock.advance(MINUTE)
    await w.nextIdle(true)
    expect(w.roundsOf('observation-projection')).toEqual([failed, failed])

    reads.restore()
    w.clock.advance(MINUTE)
    await w.nextIdle(true)
    expect(w.roundsOf('observation-projection').slice(0, 3)).toEqual([failed, failed, 'ended'])
    expect(w.counts.running).toBe(1)
  }, 30_000)

  // Found 2026-12-25: marking in the caller's transaction woke the parked loop at once. With a
  // transition hint waiting, the loop first reads the ancestors of the hinted task. That read met
  // the open transaction, and the daemon logged "ERROR [run-observation] run observation
  // background work failed" (CrossContextTransactionError, SQLite). So the ancestors are read from
  // the database here, by the real hint merger. PostgreSQL has no such guard: there the case only
  // shows that both units are projected after the commit, which the idle poll would do too. The
  // contract case in rfc633-projection-pipeline.test.ts is what fails on both engines.
  test('marks set in a caller’s transaction leave the parked loop alone until the caller commits and wakes it', async () => {
    const ended = ['marked', 'hinted']
    // Ended before this start: only the mark and the hint bring them to the loop.
    const fake = fakeProcessSources({
      tasks: ended.map((id) => task(id, { status: 'done', finishedAt: NOW - MINUTE })),
    })
    const planned = plannedAssemblers()
    for (const id of ended)
      planned.plans.set(id, {
        facts: factsOf({
          unit: unitOf({
            id,
            taskId: id,
            startedAt: NOW - HOUR_MS,
            endedAt: NOW - MINUTE,
          }),
        }),
      })
    const { ancestors } = createProcessTaskFacts(harness.db, processTaskMembership, () => NOW)
    const recording = recordingStore(createProjectionStore(harness.db))
    const reported: unknown[] = []
    const projection = createObservationProjection({
      work: openApplicationWork(),
      db: harness.db,
      sources: { ...fake.sources, tasks: { ...fake.sources.tasks, ancestors } },
      store: recording.store,
      assemblers: planned.assemblers,
      clock: handClock(NOW).now,
      isolation: harness.capabilities.isolation,
      owner: 'instance-1',
      report: (error) => void reported.push(error),
      rounds: uncheckedRounds,
    })
    const drain = projection.executionJobs.projection
    started.push(drain)
    drain.start()
    // The first idle slice ends with the drain time; after it the loop is parked on its latch.
    await eventually(
      async () =>
        recording.calls.some(
          (call) =>
            call.method === 'setState' &&
            call.args[0] === PROJECTION_STATE_KEYS.drainedAt &&
            call.settled,
        ),
      (idle) => idle,
      { what: 'the first idle slice' },
    )
    await macrotask()
    for (const id of ended) expect(await unitState(harness.db, id)).toBeNull()

    projection.factChanges.changed({ taskIds: ['hinted'], urgency: 'transition' })
    await harness.session.transaction(async (tx) => {
      await projection.marks.markTasksInTx(tx, ['marked'], 'transition')
      // The transaction goes on: a loop woken by the mark would run between these statements.
      const { observationUnits } = tablesOf(tx)
      for (let index = 0; index < 5; index++) await tx.select().from(observationUnits)
    })
    drain.wake()
    await eventually(
      async () => await Promise.all(ended.map((id) => unitState(harness.db, id))),
      (units) => units.every((unit) => unit?.rowState === 'projected' && !waiting(unit)),
      { what: 'the marked and the hinted unit projected' },
    )
    expect(reported).toEqual([])
  }, 30_000)

  test('stop waits for the slice in progress; no other starts', async () => {
    const gate = deferred()
    const { projector, slices } = recordingProjector(() => gate.promise)
    const w = jobsWorld(harness, {}, { projector })
    await w.store.mark([mark('u', 'transition')], NOW)
    let claims: number
    let stopping: Promise<void>
    try {
      w.start(w.drain)
      await eventually(
        async () => slices.length,
        (count) => count > 0,
        { what: 'a slice in progress' },
      )
      claims = w.recording.count('claim')
      let stopped = false
      stopping = w.drain.stop().then(() => {
        stopped = true
      })
      await macrotask()
      expect(stopped).toBe(false)
    } finally {
      // Whatever failed above, the held slice ends (the stop after the test waits for it).
      gate.resolve()
    }
    await stopping
    expect(w.recording.count('claim')).toBe(claims)
  }, 30_000)

  // RFC-739: with two loops (PostgreSQL) a stop used to be held up by the whole idle pause of the one it did not wake.
  test('a stop that finds one loop waiting and the other still looking does not sit out the idle pause', async () => {
    const w = jobsWorld(harness)
    const look = deferred<ClaimedUnit[]>()
    let looks = 0
    w.recording.replace('claim', async () => (++looks === 1 ? await look.promise : []))
    const arm = globalThis.setTimeout
    let pauses = 0
    useScopedSpy()
      .spy(globalThis, 'setTimeout')
      .mockImplementation(((run: () => void, ms?: number, ...rest: unknown[]) => {
        if (ms !== DAEMON_CADENCE.observationProjectionIdle) return arm(run, ms, ...rest)
        pauses += 1
        return arm(run, pauses === 1 ? 2 ** 30 : 0)
      }) as typeof setTimeout)

    let stopping: Promise<void>
    try {
      w.start(w.drain)
      await eventually(
        async () => pauses,
        (count) => count === 1,
        { what: 'one loop waiting' },
      )
      stopping = w.drain.stop()
    } finally {
      // Whatever failed above, the held look ends (the stop after the test waits for it).
      look.resolve([])
    }
    await stopping
    expect(pauses).toBe(1)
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
    // The ids are the ones the daemon's lifecycle program declares (a handle under another id is refused there).
    const ids = (jobs: Readonly<Record<string, ObservationJob>>) =>
      Object.fromEntries(Object.entries(jobs).map(([name, job]) => [name, job.id]))
    expect(ids(w.jobs.executionJobs)).toEqual({
      projection: 'observation-projection',
      backfill: 'observation-backfill',
      retention: 'observation-retention',
    })
    expect(ids(w.jobs.instanceJobs)).toEqual({
      hintMerger: 'observation-hint-merger',
      versionPoller: 'observation-version-poller',
    })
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

describeEachProvider('RFC-633 projection jobs — takeover review (2026-12-02)', (harness) => {
  test('"every unfinished unit projected" is about the units waiting at the start: a mark that arrives later does not hold it back', async () => {
    const gate = deferred()
    let calls = 0
    const { projector, slices } = recordingProjector(async () => {
      if (calls++ === 0) await gate.promise
      // Only what was unfinished at the start is projected; `late` stays waiting.
      const u = tablesOf(harness.db).observationUnits
      await harness.db
        .update(u)
        .set({ projectedSeq: sql`${u.dirtySeq}`, dirtyReason: null, dirtyFirstAt: null })
        .where(sql`${u.unitId} = 'running'`)
    })
    const w = jobsWorld(harness, { tasks: [task('running', { status: 'running' })] }, { projector })
    try {
      w.start(w.drain)
      await eventually(
        async () => ({ slices: slices.length, looks: w.looks.length }),
        // The lead loop's first sweep is over too: it marks `running` again, and once that unit is
        // projected such a mark would hold the flag back.
        (seen) => seen.slices > 0 && seen.looks > 0,
        { what: 'the first slice (the start marks are written) and the first sweep' },
      )
      // A unit changes a second after the start, and never gets projected in this test.
      w.clock.advance(SECOND)
      await w.store.mark([mark('late', 'live')], w.clock.now())
      expect(await w.store.state(PROJECTION_STATE_KEYS.unfinishedProjected)).toBeNull()
    } finally {
      // Whatever failed above, the held slice ends (the stop after the test waits for it).
      gate.resolve()
    }
    await eventually(
      async () => await w.store.state(PROJECTION_STATE_KEYS.unfinishedProjected),
      (value) => value === true,
      { what: 'the flag once the start marks are projected' },
    )
    // A whole look later `late` still waits, and the flag stands: not cleared, not set again.
    await w.nextIdle(true)
    expect(waiting(await unitOfDb(harness.db, 'late'))).toBe(true)
    expect(await w.store.state(PROJECTION_STATE_KEYS.unfinishedProjected)).toBe(true)
    expect(w.flagWrites()).toEqual([true])
    expect(w.reported).toEqual([])
  }, 30_000)

  // Under steady load every claim finds units: a flag asked for only when a claim comes back empty
  // would stay away for as long as the load lasts. One loop, as on SQLite: every slice is its own.
  test('…and it does not wait for an empty claim: the loop asks after a slice, before it claims again', async () => {
    /** The flag as each slice finds it: the unit of the first is not projected yet. */
    const during: unknown[] = []
    const { projector, slices } = recordingProjector(async () => {
      during.push(await w.store.state(PROJECTION_STATE_KEYS.unfinishedProjected))
      await settleAll(harness.db)
    })
    const w = jobsWorld(
      harness,
      { tasks: [task('running', { status: 'running' })] },
      { projector, budget: { ...PROJECTION_BUDGETS['read-committed'], concurrency: 1 } },
    )
    w.start(w.drain)
    await w.nextIdle(false)
    expect(slices.map((slice) => slice.map((unit) => unit.unitId))).toEqual([['running']])
    const order = w.recording.calls.flatMap((call) => {
      if (call.method === 'claim') return ['claim']
      return call.method === 'setState' &&
        call.args[0] === PROJECTION_STATE_KEYS.unfinishedProjected
        ? ['flag']
        : []
    })
    expect(during).toEqual([null])
    expect(order.slice(0, 2)).toEqual(['claim', 'flag'])
    expect(w.flagWrites()).toEqual([true])
  }, 30_000)

  // The implementation gate of the same day: handed back as a slice, a slice that one unit
  // breaks is claimed and fails again every second for good, and on SQLite everything queued
  // behind it waits. It is projected again unit by unit instead: the one that breaks the shared
  // read fails alone, and counts toward its own limit.
  test('a slice that fails as a whole is projected again unit by unit: the unit that breaks it fails alone, the others are written', async () => {
    const real = createProjectionStore(harness.db)
    const slices: string[][] = []
    const projector = {
      async project(claimed: readonly ClaimedUnit[]) {
        slices.push(claimed.map((unit) => unit.unitId))
        if (claimed.some((unit) => unit.unitId === 'bad')) throw new Error('the shared read failed')
        await real.write(
          claimed.map((unit) => ({ kind: 'skip' as const, claimed: unit })),
          NOW,
        )
        return {
          changedScopes: new Set<string>(),
          written: claimed.length,
          failed: 0,
          marks: [],
        }
      },
    } as Projector
    const w = jobsWorld(harness, {}, { projector })
    await w.store.mark(
      [mark('bad', 'transition'), mark('good-1', 'transition'), mark('good-2', 'transition')],
      NOW,
    )
    w.start(w.drain)
    await eventually(
      async () => (await unitOfDb(harness.db, 'bad')).failures,
      (failures) => failures === 1,
      { what: 'the failure of the unit that broke the slice' },
    )
    await w.nextIdle(true)
    expect(slices).toEqual([['bad', 'good-1', 'good-2'], ['bad'], ['good-1'], ['good-2']])
    expect(waiting(await unitOfDb(harness.db, 'good-1'))).toBe(false)
    expect(waiting(await unitOfDb(harness.db, 'good-2'))).toBe(false)
    // Counted, and not taken again before its back-off is over (the clock does not move).
    const bad = await unitOfDb(harness.db, 'bad')
    expect(bad).toMatchObject({ failures: 1, failureState: null, claimedBy: null })
    expect(bad.claimedUntil).toBeGreaterThan(NOW)
    expect(waiting(bad)).toBe(true)
    // The slice's failure and the unit's own are both said.
    expect(w.reported.map(String)).toEqual([
      'Error: the shared read failed',
      'Error: the shared read failed',
    ])
    expect(w.recording.count('unclaim')).toBe(0)
    // RFC-747: a unit that failed is counted on the unit; the loop itself did its round.
    expect(new Set(w.roundsOf('observation-projection'))).toEqual(new Set(['ended']))
  }, 30_000)

  test('…and when even a unit’s failure cannot be written, the rest keeps its claims: nothing is hammered', async () => {
    const calls: string[][] = []
    const projector = {
      async project(claimed: readonly ClaimedUnit[]) {
        calls.push(claimed.map((unit) => unit.unitId))
        throw new Error('the database went away')
      },
    } as Projector
    const w = jobsWorld(harness, {}, { projector })
    await w.store.mark([mark('u', 'transition'), mark('v', 'transition')], NOW)
    w.recording.replace('write', async () => {
      throw new Error('no write either')
    })
    w.start(w.drain)
    await eventually(
      async () => w.reported.length,
      (count) => count >= 3,
      { what: 'the slice, the first unit and its failure write reported' },
    )
    await w.nextIdle(true)
    // The slice, then its first unit alone — and no further: the second unit was not tried.
    expect(calls).toEqual([['u', 'v'], ['u']])
    expect(w.reported.map(String)).toEqual([
      'Error: the database went away',
      'Error: the database went away',
      'Error: no write either',
    ])
    // Both keep their claims for the lease: not taken again while the clock stands.
    for (const id of ['u', 'v'])
      expect(await unitOfDb(harness.db, id)).toMatchObject({ claimedBy: 'instance-1', failures: 0 })
    expect(w.recording.count('unclaim')).toBe(0)
    expect(w.roundsOf('observation-projection')).toContain('failed: no write either')
  }, 30_000)

  // Pins the order "both workers answered, then the stop": the stop is asked for in the same step
  // that sees no claim in flight. A claim under way could read after the hand-back, take b and c
  // and add a slice (docs/audit-backlog.md, `rfc633-projection-jobs`); the next case pins that order.
  test('stopping in the middle of that hands the rest back instead of leaving it claimed', async () => {
    const gate = deferred()
    const calls: string[][] = []
    const projector = {
      async project(claimed: readonly ClaimedUnit[]) {
        calls.push(claimed.map((unit) => unit.unitId))
        if (claimed.length > 1) throw new Error('the shared read failed')
        await gate.promise
        return { changedScopes: new Set<string>(), written: 0, failed: 0, marks: [] }
      },
    } as Projector
    const w = jobsWorld(harness, {}, { projector })
    await w.store.mark(
      [mark('a', 'transition'), mark('b', 'transition'), mark('c', 'transition')],
      NOW,
    )
    let stopping: Promise<void> | undefined
    try {
      w.start(w.drain)
      await eventually(
        async () => {
          const [asked, answered] = [w.recording.count('claim'), w.recording.settled('claim')]
          const pinned = calls.length === 2 && answered >= 2 && asked === answered
          if (pinned) stopping = w.drain.stop()
          return { slices: calls.length, asked, answered, pinned }
        },
        (seen) => seen.pinned,
        { what: 'the first unit alone in progress and no claim in flight' },
      )
    } finally {
      // Whatever failed above, the held slice ends (the stop after the test waits for it).
      gate.resolve()
    }
    await stopping
    expect(calls).toEqual([['a', 'b', 'c'], ['a']])
    expect(w.recording.calls.find((call) => call.method === 'unclaim')?.args).toEqual([
      ['b', 'c'],
      'instance-1',
    ])
    for (const id of ['b', 'c'])
      expect(await unitOfDb(harness.db, id)).toMatchObject({ claimedBy: null, claimedUntil: null })
  }, 30_000)

  // Pins the other order (docs/audit-backlog.md, `rfc633-projection-jobs`): the second worker's
  // claim is in flight at the stop and reads only after b and c were handed back. It takes them, so
  // the stop has to wait until they are written: dropped, they would stay claimed for the lease.
  // This is today's outcome: if a late claim's units are ever handed back when the loop is already
  // stopping, this case changes with it.
  test('…and a claim in flight at the stop that reads after the hand-back: what it takes is written before the stop returns', async () => {
    const real = createProjectionStore(harness.db)
    const gate = deferred()
    const lateRead = deferred()
    const calls: string[][] = []
    const projector = {
      async project(claimed: readonly ClaimedUnit[]) {
        calls.push(claimed.map((unit) => unit.unitId))
        if (calls.length === 1) throw new Error('the shared read failed once')
        if (calls.length === 2) await gate.promise
        await real.write(
          claimed.map((unit) => ({ kind: 'skip' as const, claimed: unit })),
          NOW,
        )
        return {
          changedScopes: new Set<string>(),
          written: claimed.length,
          failed: 0,
          marks: [],
        }
      },
    } as Projector
    const w = jobsWorld(harness, {}, { projector })
    await w.store.mark(
      [mark('a', 'transition'), mark('b', 'transition'), mark('c', 'transition')],
      NOW,
    )
    let asked = 0
    w.recording.replace('claim', async (input) => {
      if (++asked === 2) await lateRead.promise
      return await real.claim(input as Parameters<typeof real.claim>[0])
    })
    let stopping: Promise<void> | undefined
    try {
      w.start(w.drain)
      await eventually(
        async () => ({ slices: calls.length, asked }),
        (seen) => seen.slices === 2 && seen.asked === 2,
        { what: 'the first unit alone in progress and the second claim in flight' },
      )
      stopping = w.drain.stop()
      gate.resolve()
      await eventually(
        async () => w.recording.settled('unclaim'),
        (count) => count === 1,
        { what: 'the rest handed back' },
      )
      expect(w.recording.calls.find((call) => call.method === 'unclaim')?.args).toEqual([
        ['b', 'c'],
        'instance-1',
      ])
      for (const id of ['b', 'c']) {
        const unit = await unitOfDb(harness.db, id)
        expect(unit).toMatchObject({ claimedBy: null, claimedUntil: null })
        expect(waiting(unit)).toBe(true)
      }
      expect(w.recording.settled('claim')).toBe(1)
    } finally {
      // Whatever failed above, the held worker ends (the stop after the test waits for it).
      gate.resolve()
      lateRead.resolve()
    }
    await stopping
    for (const id of ['a', 'b', 'c']) {
      const unit = await unitOfDb(harness.db, id)
      expect(unit).toMatchObject({ claimedBy: null, claimedUntil: null })
      expect(waiting(unit)).toBe(false)
    }
    expect(calls).toEqual([['a', 'b', 'c'], ['a'], ['b', 'c']])
    expect(w.recording.count('unclaim')).toBe(1)
  }, 30_000)

  test('the sweep reads every running task and active case, a page at a time', async () => {
    const { projector } = recordingProjector()
    const runningId = (index: number) => `run-${String(index).padStart(4, '0')}`
    const activeId = (index: number) => `case-${String(index).padStart(4, '0')}`
    const w = jobsWorld(
      harness,
      {
        tasks: Array.from({ length: 501 }, (_, index) =>
          task(runningId(index), { status: 'running' }),
        ),
        cases: Array.from({ length: 501 }, (_, index) => ({
          row: caseRow({ caseId: activeId(index), state: 'active' }),
        })),
      },
      { projector },
    )
    // The four marks of a full page (500 units) are recorded and not written: writing them took
    // most of this case's time, over 5 s on a busy machine. The backfill cases below write pages of
    // that size; the last unit of each kind is a page of its own here, and is written.
    const real = createProjectionStore(harness.db)
    w.recording.replace('mark', async (...args) => {
      const [marks, now, tx] = args as Parameters<typeof real.mark>
      if (marks.length < 500) await real.mark(marks, now, tx)
    })
    w.start(w.drain)
    await w.nextIdle(false)
    // 500 and then 1: two pages each.
    expect(w.counts).toEqual({ running: 2, active: 2 })
    // Every one of them, once by the start marks and once by the sweep.
    const markedFor = (reason: string) =>
      w.recording.calls
        .filter((call) => call.method === 'mark')
        .flatMap((call) => call.args[0] as Parameters<typeof real.mark>[0])
        .filter((unit) => unit.reason === reason)
        .map((unit) => unit.unitId)
        .sort()
    const everyUnit = [
      ...Array.from({ length: 501 }, (_, index) => activeId(index)),
      ...Array.from({ length: 501 }, (_, index) => runningId(index)),
    ]
    expect(markedFor('transition')).toEqual(everyUnit)
    expect(markedFor('sweep')).toEqual(everyUnit)
    // The start marks and the sweep both reached the last of them.
    expect((await unitOfDb(harness.db, runningId(500))).dirtySeq).toBe(2)
    expect((await unitOfDb(harness.db, activeId(500))).dirtySeq).toBe(2)
    expect(w.reported).toEqual([])
  }, 60_000)

  test('failed units are looked at every hour and tried again once a day has passed', async () => {
    const { projector } = recordingProjector()
    const w = jobsWorld(harness, {}, { projector })
    const retries = () =>
      w.recording.calls
        .filter((call) => call.method === 'retryFailed')
        .map((call) => call.args[0] as { cutoff: number; now: number; limit: number })
    w.start(w.drain)
    await w.nextIdle(false)
    expect(retries()).toEqual([{ cutoff: NOW - DAY_MS, now: NOW, limit: 1_000 }])
    expect(await w.store.state(PROJECTION_STATE_KEYS.failedRetryRanAt)).toBe(NOW)

    w.clock.advance(59 * MINUTE)
    await w.nextIdle(true)
    expect(retries()).toHaveLength(1)

    w.clock.advance(MINUTE)
    await w.nextIdle(true)
    expect(retries()).toHaveLength(2)
    expect(retries()[1]).toEqual({
      cutoff: NOW + HOUR_MS - DAY_MS,
      now: NOW + HOUR_MS,
      limit: 1_000,
    })
    expect(await w.store.state(PROJECTION_STATE_KEYS.failedRetryRanAt)).toBe(NOW + HOUR_MS)
  }, 30_000)

  test('an idle loop writes the drain time at most every 15 seconds', async () => {
    const { projector } = recordingProjector()
    const w = jobsWorld(harness, {}, { projector, drainedWriteMs: 15_000 })
    const writes = () =>
      w.recording.calls.filter(
        (call) => call.method === 'setState' && call.args[0] === PROJECTION_STATE_KEYS.drainedAt,
      ).length
    const idleSlice = async () => {
      const before = w.recording.settled('claim')
      w.drain.wake?.()
      await eventually(
        async () => w.recording.settled('claim'),
        (count) => count > before,
        { what: 'another slice' },
      )
    }
    w.start(w.drain)
    await w.nextIdle(false)
    expect(writes()).toBe(1)
    // Two more idle slices at the same moment (the second starts once the first is over).
    await idleSlice()
    await idleSlice()
    expect(writes()).toBe(1)

    w.clock.advance(14 * SECOND)
    await idleSlice()
    await idleSlice()
    expect(writes()).toBe(1)

    w.clock.advance(SECOND)
    await w.nextIdle(true)
    expect(writes()).toBe(2)
    expect(await w.store.state(PROJECTION_STATE_KEYS.drainedAt)).toBe(NOW + 15 * SECOND)
  }, 30_000)
})

describe('RFC-633 §6 — the backfill’s progress is of the history there is', () => {
  test('the span covered, of the span from the start back to the oldest unit', () => {
    const state = { startedAt: NOW, historyFrom: NOW - 30 * DAY_MS, coveredFrom: NOW }
    expect(backfillProgressOf(state, NOW)).toEqual({ done: 0, total: 30 * DAY_MS })
    expect(backfillProgressOf({ ...state, coveredFrom: NOW - 15 * DAY_MS }, NOW + HOUR_MS)).toEqual(
      {
        done: 15 * DAY_MS,
        total: 30 * DAY_MS,
      },
    )
    // The coverage may pass the oldest unit (one of the two cursors is done): never above the total.
    expect(
      backfillProgressOf({ ...state, coveredFrom: NOW - PROJECTION_RETENTION_MS }, NOW),
    ).toEqual({ done: 30 * DAY_MS, total: 30 * DAY_MS })
  })

  test('complete is all of the retention period; a state written before the history was recorded keeps the old measure', () => {
    expect(
      backfillProgressOf(
        { startedAt: NOW, historyFrom: NOW - DAY_MS, coveredFrom: NOW, complete: true },
        NOW,
      ),
    ).toEqual({ done: PROJECTION_RETENTION_MS, total: PROJECTION_RETENTION_MS })
    expect(backfillProgressOf({ coveredFrom: NOW - 10 * DAY_MS }, NOW)).toEqual({
      done: 10 * DAY_MS,
      total: PROJECTION_RETENTION_MS,
    })
  })

  test('nothing to backfill: a total that can be divided by', () => {
    expect(backfillProgressOf({ startedAt: NOW, historyFrom: NOW, coveredFrom: NOW }, NOW)).toEqual(
      {
        done: 0,
        total: 1,
      },
    )
  })
})

describe('RFC-633 §10 — `observation.changed` at most once a second from one instance', () => {
  type Changed = Extract<ObservationWsMessage, { type: 'observation.changed' }>
  const changed = (versions: Record<string, number>, at = NOW): Changed => {
    const items = Object.entries(versions).map(([scope, version]) => ({ scope, version }))
    return {
      type: 'observation.changed',
      changed: items as [(typeof items)[number], ...typeof items],
      at,
    }
  }
  const hubOf = (changedIntervalMs?: number) => {
    const hub = createFrameHub(changedIntervalMs === undefined ? {} : { changedIntervalMs })
    const frames: ObservationWsMessage[] = []
    hub.subscribe((frame) => void frames.push(frame))
    const versionsOf = () =>
      frames
        .filter((frame): frame is Changed => frame.type === 'observation.changed')
        .map((frame) => Object.fromEntries(frame.changed.map((item) => [item.scope, item.version])))
    return { hub, frames, versionsOf }
  }

  test('the production interval is one second', () => {
    expect(CHANGED_FRAME_INTERVAL_MS).toBe(1_000)
  })

  test('a version is sent once, whoever reports it: the slice that moved it, then the poller', () => {
    const { hub, versionsOf } = hubOf()
    hub.emit(changed({ all: 1, 'type:workflow': 1 }))
    // The poller reads the same versions a moment later, and one that moved meanwhile.
    hub.emit(changed({ all: 1, 'type:workflow': 1 }))
    hub.emit(changed({ all: 2, 'type:workflow': 1 }))
    // An older version read late is never sent after a newer one.
    hub.emit(changed({ all: 1 }))
    expect(versionsOf()).toEqual([{ all: 1, 'type:workflow': 1 }, { all: 2 }])
  })

  test('the first frame at once; what moves within the interval merged into one frame after it', async () => {
    const { hub, versionsOf } = hubOf(120)
    hub.emit(changed({ all: 1 }, NOW))
    expect(versionsOf()).toEqual([{ all: 1 }])
    hub.emit(changed({ all: 2, 'type:workflow': 1 }, NOW + 10))
    hub.emit(changed({ all: 3, 'type:agent': 1 }, NOW + 20))
    expect(versionsOf()).toHaveLength(1)
    await eventually(
      async () => versionsOf(),
      (frames) => frames.length === 2,
      { what: 'the merged frame' },
    )
    // The newest version of each scope, once.
    expect(versionsOf()[1]).toEqual({ all: 3, 'type:workflow': 1, 'type:agent': 1 })
    await new Promise((resolve) => setTimeout(resolve, 200))
    expect(versionsOf()).toHaveLength(2)
    // After a quiet interval the next frame is at once again.
    hub.emit(changed({ all: 4 }, NOW + 500))
    expect(versionsOf()).toHaveLength(3)
  })

  // The implementation gate of the same day: a version was counted as sent when it was emitted,
  // whoever was there. While the instance's relay is detached (the instance is paused), what a
  // slice reported was lost — and the poller's later frame of the same version dropped as "sent".
  test('a version nobody was there to receive goes out when a listener is back, once', async () => {
    const hub = createFrameHub()
    hub.emit(changed({ all: 1, 'type:workflow': 1 }, NOW))
    hub.emit(changed({ all: 2 }, NOW + 1))
    const frames: ObservationWsMessage[] = []
    const off = hub.subscribe((frame) => void frames.push(frame))
    // Never from inside `subscribe`.
    expect(frames).toEqual([])
    await eventually(
      async () => frames.length,
      (count) => count === 1,
      { what: 'what moved meanwhile' },
    )
    expect(frames[0]).toEqual(changed({ all: 2, 'type:workflow': 1 }, NOW + 1))
    // The poller reads the same versions afterwards: already sent.
    hub.emit(changed({ all: 2, 'type:workflow': 1 }, NOW + 2))
    expect(frames).toHaveLength(1)

    // Detached again while a frame is held back by the rate limit: it is kept, not lost.
    const held = createFrameHub({ changedIntervalMs: 60 })
    const seen: ObservationWsMessage[] = []
    const first = held.subscribe((frame) => void seen.push(frame))
    held.emit(changed({ all: 1 }, NOW))
    held.emit(changed({ all: 2 }, NOW + 1))
    first()
    await new Promise((resolve) => setTimeout(resolve, 120))
    expect(seen).toHaveLength(1)
    held.subscribe((frame) => void seen.push(frame))
    await eventually(
      async () => seen.length,
      (count) => count === 2,
      { what: 'the held version, to the new listener' },
    )
    expect(seen[1]).toEqual(changed({ all: 2 }, NOW + 1))
    off()
  })

  test('the other frames are never held', () => {
    const { hub, frames } = hubOf(60_000)
    hub.emit(changed({ all: 1 }))
    hub.emit(changed({ all: 2 }))
    hub.emit({ type: 'observation.lag', lagMs: 3_000 })
    hub.emit({ type: 'observation.backfill', done: 1, total: 2, coveredFrom: NOW })
    expect(frames.map((frame) => frame.type)).toEqual([
      'observation.changed',
      'observation.lag',
      'observation.backfill',
    ])
  })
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
    // The progress is of the history there is (the oldest unit inside retention started
    // `PAGE + 1` minutes ago), not of the whole retention period.
    expect(first.received.map((item) => item.frame)).toContainEqual({
      type: 'observation.backfill',
      done: 0,
      total: (PAGE + 1) * MINUTE,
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
    // All but the last minute of the history is covered.
    expect((await coverageOf(second.store, NOW)).backfill).toEqual({
      done: PAGE * MINUTE,
      total: (PAGE + 1) * MINUTE,
    })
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

  test('RFC-747: a page that cannot be read stays counted while the marks made before it wait for projection', async () => {
    const w = backfillWorld(3, 2)
    const reads = useScopedSpy()
    reads
      .spy(w.sources.employees, 'casePage')
      .mockRejectedValue(new Error('the cases cannot be read'))
    const failed = 'failed: the cases cannot be read'
    const told = async (count: number) =>
      await eventually(
        async () => w.roundsOf('observation-backfill'),
        (rounds) => rounds.length >= count,
        { what: `${count} rounds told`, timeoutMs: 20_000 },
      )
    w.start(w.backfill)
    await told(1)
    // The tasks of the page are marked and wait: the looks from here on only find that out.
    expect(await reasonOf(harness.db, taskId(0))).toBe('backfill')
    const looks = w.recording.settled('backlog')
    w.backfill.wake?.()
    await eventually(
      async () => w.recording.settled('backlog'),
      (count) => count >= looks + 2,
      { what: 'two more looks', timeoutMs: 20_000 },
    )
    expect(w.roundsOf('observation-backfill')).toEqual([failed])

    // Projected: the same page is read again.
    await settleAll(harness.db)
    await told(2)
    expect(w.roundsOf('observation-backfill')).toEqual([failed, failed])

    reads.restore()
    await settleAll(harness.db)
    await told(3)
    expect(w.roundsOf('observation-backfill').slice(0, 3)).toEqual([failed, failed, 'ended'])
    expect(await reasonOf(harness.db, caseId(0))).toBe('backfill')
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

    test('RFC-747: a lag that cannot be read is counted at every try, and the polls in between do not clear it', async () => {
      const w = jobsWorld(harness)
      let away = true
      w.recording.replace('backlog', async (...args) => {
        if (away) throw new Error('the lag cannot be read')
        return await createProjectionStore(harness.db).backlog(...(args as [number]))
      })
      const failed = 'failed: the lag cannot be read'
      const rounds = () => w.roundsOf('observation-version-poller')
      /** Two more polls: the second begins once the first has said how it ended. */
      const polled = async () => {
        const seen = w.recording.count('versions')
        w.poller.wake?.()
        await eventually(
          async () => w.recording.count('versions'),
          (count) => count >= seen + 2,
          { what: 'two more polls' },
        )
      }
      w.start(w.poller)
      await polled()
      await polled()
      expect(rounds()).toEqual([failed])

      w.clock.advance(5 * SECOND)
      await polled()
      expect(rounds()).toEqual([failed, failed])

      away = false
      w.clock.advance(5 * SECOND)
      await polled()
      expect(rounds().slice(0, 3)).toEqual([failed, failed, 'ended'])
      // The versions themselves were read all the while.
      expect(w.reported.map((error) => (error as Error).message)).toEqual([
        'the lag cannot be read',
        'the lag cannot be read',
      ])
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
