// RFC-633 §14 items 3–4 (design/RFC-633-observability-complete-live-statistics/design.md §2.3, §4,
// §5.1, §7.2, §7.3, §8.10) — the statistics projection's write pipeline end to end: marks, the
// projector over the fact ports, the store, and the participants the owners' transactions call, on
// both engines, with in-memory fact ports and assemblers that hand over what each test sets.
//
// Why this test exists: each step is simple; what goes wrong is the hand-over between them. A mark
// that does not reach the tasks above a changed child (or the case a host task serves) leaves
// their statistics stale until the next sweep; a host task projected as a unit counts a case's
// calls twice; a case finalised before its lifecycle events are published freezes a wrong state; a
// deletion that marks nothing leaves the ancestors' numbers counting a task that is gone. This file
// locks:
//   - §5.1: one mark of a task marks it, every task above it and every unit holding it, in one
//     write (two hops in one, a deep new child included); a case mark marks only the case;
//   - §4 step 2: what each id is (unit, a digital employee's host → its case marked, a retired kind
//     → non-unit with viewers, no task or case row → tombstone); a unit whose facts break the batch
//     fails alone; calls placed one by one, alerts kept;
//   - §4 step 6: final for an ended task, for a case only once its lifecycle outbox is published;
//     a reopening clears it;
//   - §7.3 / §4 step 4.2: a case keeps the rows and the usage of an archived host task; an archived
//     unit is skipped when marked again (it stays visible as it was);
//   - §7.2: the deletion participant — tombstone, the references gone, the ancestors marked in the
//     deletion transaction, the versions moved and a frame sent after the commit; a rollback leaves
//     it all; a child deleted after its parent was finalised; a deleted host task updates its case;
//   - §7.3: the archive readiness rule (terminal states incl. interrupted and failed projections,
//     host tasks by their case, never-projected within / before retention, preview writes no mark)
//     and a left-out root that is archivable on the next round;
//   - §2.3 / §8.10: the hint merger — merged per flush, transition before live, failures put back
//     and failing that flush (RFC-747: the merger's round has to end as a failure); running calls'
//     usage moves the versions of the scopes holding them at most once a second, a platform call
//     moves `all`, and no unit is projected for it.
import { uncheckedRounds } from './helpers/jobOutcomes'
import { openApplicationWork } from './helpers/applicationWorkFixture'
import { describe, expect, test } from 'bun:test'

import {
  USAGE_VERSION_MS,
  createHintMerger,
  createMarkCommands,
  type MarkCommands,
} from '@/modules/run-observability/application/projection/marks'
import {
  createArchiveParticipant,
  createObservationProjection,
} from '@/modules/run-observability/application/projection/projection'
import type { ObservationArchiveTree } from '@/modules/run-observability/application/projection/participants'
import {
  createProjector,
  type ProjectionRun,
} from '@/modules/run-observability/application/projection/projector'
import type { ProcessUnitFacts } from '@/modules/run-observability/domain/process/model'
import type { ProjectedFactRow } from '@/modules/run-observability/domain/projection/rows'
import { createProjectionStore } from '@/modules/run-observability/infrastructure/projection/projectionStore'
import type { ProcessTaskUnitRow } from '@/platform/contracts/processFacts'
import type { ObservationWsMessage } from '@agent-workflow/shared'
import { describeEachProvider, type ProviderHarness } from './helpers/eachProvider'
import { eventually } from './helpers/eventually'
import {
  alertRow,
  callRow,
  caseRow,
  fakeProcessSources,
  taskUnit,
  type FakeProcessData,
} from './helpers/processMetricsFakes'
import {
  DAY_MS,
  T0,
  deferred,
  factKeysOfDb,
  factsOfDb,
  handClock,
  plannedAssemblers,
  recordingStore,
  seedFactRow,
  seedUnitRow,
  unitOfDb,
  unitState,
  viewersOfDb,
  waiting,
} from './helpers/rfc633ProjectionFixtures'
import {
  HOUR,
  callOf,
  factsOf,
  gateOf,
  invokedOf,
  runOf,
  tokens,
  unitOf,
} from './helpers/rfc630ProcessBuilders'

/** A succeeded workflow unit; `over` changes what a test cares about. */
const taskFacts = (taskId: string, over: Partial<ProcessUnitFacts> = {}): ProcessUnitFacts =>
  factsOf({ unit: unitOf({ id: taskId, taskId, startedAt: T0, endedAt: T0 + HOUR }), ...over })

const caseFacts = (caseId: string, over: Partial<ProcessUnitFacts> = {}): ProcessUnitFacts =>
  factsOf({
    unit: unitOf({
      id: caseId,
      taskId: null,
      type: 'digital-employee',
      subjectId: 'emp-1',
      startedAt: T0,
      endedAt: T0 + HOUR,
    }),
    usageTaskIds: [],
    ...over,
  })

/** A workflow task as the fact ports list it: done, an hour long, unless said otherwise. */
const workflowTask = (taskId: string, over: Partial<ProcessTaskUnitRow> = {}) => ({
  kind: 'workflow' as const,
  row: taskUnit({ taskId, startedAt: T0, finishedAt: T0 + HOUR, ...over }),
})

function world(harness: ProviderHarness, seed: Partial<FakeProcessData> = {}) {
  const fake = fakeProcessSources(seed)
  const store = createProjectionStore(harness.db)
  const planned = plannedAssemblers()
  const clock = handClock()
  const projector = createProjector({
    sources: fake.sources,
    store,
    assemblers: planned.assemblers,
    clock: clock.now,
  })
  return { ...fake, store, planned, clock, projector }
}
type World = ReturnType<typeof world>

/** One slice of the drain loop: claim what waits, project it, write the marks it found. */
async function drain(w: World): Promise<ProjectionRun> {
  w.clock.advance(5_000)
  const claimed = await w.store.claim({
    owner: 'test-slice',
    now: w.clock.now(),
    leaseMs: 60_000,
    throttleMs: 2_000,
    live: 100,
    background: 100,
  })
  const run = await w.projector.project(claimed)
  if (run.marks.length > 0) await w.store.mark(run.marks, w.clock.now())
  return run
}

describeEachProvider('RFC-633 projection pipeline — marks reach what holds a task', (harness) => {
  test('one mark of a task marks it, the tasks above it and the units holding it, in one write', async () => {
    const w = world(harness, {
      // root → mid → leaf: the leaf's rounds are inherited above it, and a new deep child is in
      // their `invoked`.
      descendants: [
        { unitTaskId: 'root', taskId: 'mid', callNodeId: null, callNodeRunId: null },
        { unitTaskId: 'root', taskId: 'leaf', callNodeId: null, callNodeRunId: null },
        { unitTaskId: 'mid', taskId: 'leaf', callNodeId: null, callNodeRunId: null },
      ],
    })
    // Already projected: a unit that started the leaf, and a case the leaf serves as a host.
    await seedUnitRow(harness.db, { unitId: 'starter' })
    await seedFactRow(harness.db, {
      unitId: 'starter',
      kind: 'invoked',
      rowKey: 'leaf',
      kRef: 'leaf',
    })
    await seedUnitRow(harness.db, {
      unitId: 'case-1',
      unitKind: 'case',
      type: 'digital-employee',
      subjectId: 'emp-1',
    })
    await seedFactRow(harness.db, {
      unitId: 'case-1',
      kind: 'host-ref',
      rowKey: 'leaf',
      kRef: 'leaf',
      kStatus: 'present',
      type: 'digital-employee',
      capability: 'emp-1',
    })
    const recording = recordingStore(w.store)
    let wakes = 0
    const marks = createMarkCommands({
      sources: w.sources,
      store: recording.store,
      clock: w.clock.now,
      wake: () => {
        wakes++
      },
    })
    await marks.mark({ taskIds: ['leaf'] }, 'transition')
    expect(recording.count('mark')).toBe(1)
    expect(wakes).toBe(1)
    for (const [id, kind] of [
      ['leaf', 'task'],
      ['mid', 'task'],
      ['root', 'task'],
      ['starter', 'task'],
      ['case-1', 'case'],
    ] as const) {
      expect(await unitOfDb(harness.db, id)).toMatchObject({
        unitKind: kind,
        dirtySeq: 1,
        dirtyReason: 'transition',
        dirtyFirstAt: T0,
      })
    }

    // A case's own change marks only the case; nothing to mark writes nothing.
    await marks.mark({ caseIds: ['case-2'] }, 'live')
    expect(await unitOfDb(harness.db, 'case-2')).toMatchObject({
      unitKind: 'case',
      dirtyReason: 'live',
    })
    expect(recording.count('holders')).toBe(1)
    await marks.mark({}, 'live')
    expect(recording.count('mark')).toBe(2)
    expect(wakes).toBe(2)
  })

  test('a durable consumer marks inside its delivery transaction: a rollback marks nothing', async () => {
    const w = world(harness)
    const projection = createObservationProjection({
      work: openApplicationWork(),
      rounds: uncheckedRounds,
      db: harness.db,
      sources: w.sources,
      store: w.store,
      assemblers: w.planned.assemblers,
      clock: w.clock.now,
      isolation: harness.capabilities.isolation,
      owner: 'test',
      report: (error) => {
        throw error
      },
    })
    await expect(
      harness.session.transaction(async (tx) => {
        await projection.marks.markTasksInTx(tx, ['rolled-back'], 'transition')
        throw new Error('delivery failed')
      }),
    ).rejects.toThrow('delivery failed')
    expect(await unitState(harness.db, 'rolled-back')).toBeNull()
    await harness.session.transaction(async (tx) => {
      await projection.marks.markTasksInTx(tx, ['ended'], 'transition')
      await projection.marks.markTasksInTx(tx, ['stepped'], 'live')
    })
    expect((await unitOfDb(harness.db, 'ended')).dirtyReason).toBe('transition')
    expect((await unitOfDb(harness.db, 'stepped')).dirtyReason).toBe('live')
  })

  // Found 2026-12-25: marking in the caller's transaction woke the drain loop before the commit.
  // The loop's reads then met the open transaction, and the daemon logged "ERROR [run-observation]
  // run observation background work failed" (CrossContextTransactionError, SQLite). This case
  // locks who wakes the loop; rfc633-projection-jobs.test.ts has the loop itself.
  // It also locks the order: a loop woken before the mark is stored finds nothing to claim. A read
  // started in the wake callback answers after the callback, and by then a late write may be in.
  // So the store reads the row back when its write is done, and the callback looks at that.
  test('marking in the caller’s transaction never wakes the drain loop; marking without one wakes it once', async () => {
    const w = world(harness)
    let wakes = 0
    let ownWriteStored = false
    const storedWhenWoken: boolean[] = []
    const marks = createMarkCommands({
      sources: w.sources,
      store: {
        ...w.store,
        async mark(units, now, tx) {
          await w.store.mark(units, now, tx)
          if (tx === undefined) ownWriteStored = (await unitState(harness.db, 'own-write')) !== null
        },
      },
      clock: w.clock.now,
      wake: () => {
        wakes++
        storedWhenWoken.push(ownWriteStored)
      },
    })
    const wakesInside: number[] = []
    await harness.session.transaction(async (tx) => {
      await marks.mark({ taskIds: ['committed'] }, 'transition', tx)
      wakesInside.push(wakes)
    })
    const wakesAfterCommit = wakes
    await expect(
      harness.session.transaction(async (tx) => {
        await marks.mark({ taskIds: ['rolled-back'] }, 'transition', tx)
        wakesInside.push(wakes)
        throw new Error('delivery failed')
      }),
    ).rejects.toThrow('delivery failed')
    expect({ wakesInside, wakesAfterCommit, wakesAfterRollback: wakes }).toEqual({
      wakesInside: [0, 0],
      wakesAfterCommit: 0,
      wakesAfterRollback: 0,
    })
    expect((await unitOfDb(harness.db, 'committed')).dirtyReason).toBe('transition')
    expect(await unitState(harness.db, 'rolled-back')).toBeNull()

    await marks.mark({ taskIds: ['own-write'] }, 'transition')
    expect(wakes).toBe(1)
    expect(storedWhenWoken).toEqual([true])
  })
})

describeEachProvider('RFC-633 projection pipeline — the projector', (harness) => {
  test('each id is what it is: a unit, a host task (its case marked), a retired kind, a task or case that is gone', async () => {
    const w = world(harness, {
      tasks: [{ ...workflowTask('unit'), collaborators: ['carol'] }],
      hostTasks: [
        {
          roundId: 'round-1',
          taskId: 'host',
          caseId: 'case-1',
          ownerUserId: 'alice',
          startedAt: T0,
          status: 'done',
          finishedAt: T0 + HOUR,
        },
        {
          roundId: 'round-2',
          taskId: 'retired',
          subjectKind: 'code-round',
          ownerUserId: 'dave',
          startedAt: T0 - HOUR,
          status: 'failed',
          finishedAt: T0,
        },
      ],
    })
    w.planned.plans.set('unit', { facts: taskFacts('unit') })
    await w.store.mark(
      [
        { unitId: 'unit', unitKind: 'task', reason: 'transition' },
        { unitId: 'host', unitKind: 'task', reason: 'live' },
        { unitId: 'retired', unitKind: 'task', reason: 'transition' },
        { unitId: 'gone', unitKind: 'task', reason: 'transition' },
        { unitId: 'case-gone', unitKind: 'case', reason: 'transition' },
      ],
      T0,
    )
    const run = await drain(w)
    expect({ written: run.written, failed: run.failed }).toEqual({ written: 5, failed: 0 })
    // The host task's facts are its case's: the case is projected next.
    expect(run.marks).toEqual([{ unitId: 'case-1', unitKind: 'case', reason: 'live' }])
    expect((await unitOfDb(harness.db, 'case-1')).dirtyReason).toBe('live')

    expect(await unitOfDb(harness.db, 'unit')).toMatchObject({
      rowState: 'projected',
      type: 'workflow',
      terminalAt: T0 + HOUR,
      lastProjectedAt: w.clock.now(),
    })
    expect(await viewersOfDb(harness.db, 'unit')).toEqual(['alice:owner', 'carol:collaborator'])
    expect(await unitOfDb(harness.db, 'host')).toMatchObject({
      rowState: 'non-unit',
      ownerUserId: 'alice',
      startedAt: T0,
      terminalAt: T0 + HOUR,
    })
    expect(await viewersOfDb(harness.db, 'host')).toEqual(['alice:owner'])
    expect(await unitOfDb(harness.db, 'retired')).toMatchObject({
      rowState: 'non-unit',
      ownerUserId: 'dave',
      terminalAt: T0,
    })
    expect(await viewersOfDb(harness.db, 'retired')).toEqual(['dave:owner'])
    expect(await unitOfDb(harness.db, 'gone')).toMatchObject({
      rowState: 'tombstone',
      unitKind: 'task',
    })
    expect(await unitOfDb(harness.db, 'case-gone')).toMatchObject({
      rowState: 'tombstone',
      unitKind: 'case',
    })
    for (const id of ['unit', 'host', 'retired', 'gone', 'case-gone'])
      expect(waiting(await unitOfDb(harness.db, id))).toBe(false)
  })

  test('a unit whose facts break the batch fails alone; the others are projected', async () => {
    const w = world(harness, {
      tasks: [workflowTask('good-1'), workflowTask('bad'), workflowTask('good-2')],
    })
    w.planned.plans.set('good-1', { facts: taskFacts('good-1') })
    w.planned.plans.set('bad', new Error('broken facts'))
    w.planned.plans.set('good-2', { facts: taskFacts('good-2') })
    await w.store.mark(
      ['good-1', 'bad', 'good-2'].map((unitId) => ({
        unitId,
        unitKind: 'task' as const,
        reason: 'transition' as const,
      })),
      T0,
    )
    const run = await drain(w)
    expect({ written: run.written, failed: run.failed }).toEqual({ written: 2, failed: 1 })
    expect(w.planned.batches).toEqual([
      ['bad', 'good-1', 'good-2'],
      ['bad'],
      ['good-1'],
      ['good-2'],
    ])
    expect((await unitOfDb(harness.db, 'good-1')).rowState).toBe('projected')
    expect((await unitOfDb(harness.db, 'good-2')).rowState).toBe('projected')
    const bad = await unitOfDb(harness.db, 'bad')
    expect(bad).toMatchObject({ rowState: 'placeholder', failures: 1, failureState: null })
    expect(waiting(bad)).toBe(true)
  })

  // Takeover review (2026-12-02), A-F2. The loaders' failures were already one unit's own (above);
  // everything after them was not: facts that could not be turned into rows, or rows the database
  // refused, threw out of the whole slice. Nothing of it was written, no failure was counted, and
  // the same slice was claimed and thrown again when its lease ran out — for good. A unit marked
  // by the backfill stopped the backfill behind it.
  test('facts that cannot be turned into rows fail their unit alone; the others are written', async () => {
    const w = world(harness, {
      tasks: [workflowTask('good-1'), workflowTask('bad'), workflowTask('good-2')],
    })
    const usage = [callOf({ tokenClasses: tokens(10) })]
    w.planned.plans.set('good-1', { facts: taskFacts('good-1', { usage }) })
    w.planned.plans.set('bad', {
      facts: taskFacts('bad', { usage }),
      sourceTaskOfRow: () => {
        throw new Error('this row has no place')
      },
    })
    w.planned.plans.set('good-2', { facts: taskFacts('good-2', { usage }) })
    await w.store.mark(
      ['good-1', 'bad', 'good-2'].map((unitId) => ({
        unitId,
        unitKind: 'task' as const,
        reason: 'transition' as const,
      })),
      T0,
    )
    const run = await drain(w)
    expect({ written: run.written, failed: run.failed }).toEqual({ written: 2, failed: 1 })
    expect(await unitOfDb(harness.db, 'good-1')).toMatchObject({ rowState: 'projected', calls: 1 })
    expect(await unitOfDb(harness.db, 'good-2')).toMatchObject({ rowState: 'projected', calls: 1 })
    const bad = await unitOfDb(harness.db, 'bad')
    expect(bad).toMatchObject({ rowState: 'placeholder', failures: 1, failureState: null })
    expect(waiting(bad)).toBe(true)
    // It is tried again (after its back-off), and written once its facts are right.
    w.planned.plans.set('bad', { facts: taskFacts('bad', { usage }) })
    w.clock.advance(60_000)
    const again = await drain(w)
    expect({ written: again.written, failed: again.failed }).toEqual({ written: 1, failed: 0 })
    expect(await unitOfDb(harness.db, 'bad')).toMatchObject({
      rowState: 'projected',
      failures: 0,
      calls: 1,
    })
  })

  test('rows the database refuses fail their unit alone: the batch is written again unit by unit', async () => {
    const w = world(harness, {
      tasks: [workflowTask('good-1'), workflowTask('bad'), workflowTask('good-2')],
    })
    for (const id of ['good-1', 'bad', 'good-2'])
      w.planned.plans.set(id, {
        facts: taskFacts(id, { usage: [callOf({ tokenClasses: tokens(10) })] }),
      })
    // A store whose write refuses any batch that holds the rows of `bad`.
    const recording = recordingStore(w.store)
    const writes: string[][] = []
    recording.replace('write', async (...args: unknown[]) => {
      const [outcomes, now] = args as Parameters<typeof w.store.write>
      writes.push(outcomes.map((outcome) => `${outcome.claimed.unitId}:${outcome.kind}`))
      if (
        outcomes.some((outcome) => outcome.kind === 'projected' && outcome.claimed.unitId === 'bad')
      )
        throw new Error('a row of bad cannot be written')
      return await w.store.write(outcomes, now)
    })
    const projector = createProjector({
      sources: w.sources,
      store: recording.store,
      assemblers: w.planned.assemblers,
      clock: w.clock.now,
    })
    await w.store.mark(
      ['good-1', 'bad', 'good-2'].map((unitId) => ({
        unitId,
        unitKind: 'task' as const,
        reason: 'transition' as const,
      })),
      T0,
    )
    w.clock.advance(5_000)
    const claim = () =>
      w.store.claim({
        owner: 'test-slice',
        now: w.clock.now(),
        leaseMs: 60_000,
        throttleMs: 2_000,
        live: 100,
        background: 100,
      })
    const run = await projector.project(await claim())
    expect({ written: run.written, failed: run.failed }).toEqual({ written: 2, failed: 1 })
    expect(writes.map((batch) => batch.sort())).toEqual([
      // The batch, refused as a whole…
      ['bad:projected', 'good-1:projected', 'good-2:projected'],
      // …then each unit by itself. One that cannot be written is tried twice — what refuses a
      // write is often gone the next moment — before its failure is recorded.
      ['bad:projected'],
      ['bad:projected'],
      ['bad:failed'],
      ['good-1:projected'],
      ['good-2:projected'],
    ])
    expect((await unitOfDb(harness.db, 'good-1')).rowState).toBe('projected')
    expect((await unitOfDb(harness.db, 'good-2')).rowState).toBe('projected')
    expect(await unitOfDb(harness.db, 'bad')).toMatchObject({
      rowState: 'placeholder',
      failures: 1,
      failureState: null,
    })

    // A slice of that one unit: its failure is recorded just the same.
    w.clock.advance(60_000)
    const alone = await projector.project(await claim())
    expect({ written: alone.written, failed: alone.failed }).toEqual({ written: 0, failed: 1 })
    expect((await unitOfDb(harness.db, 'bad')).failures).toBe(2)
  })

  test('a database that takes no write at all fails the slice as a whole: no unit is blamed', async () => {
    const w = world(harness, { tasks: [workflowTask('one'), workflowTask('two')] })
    for (const id of ['one', 'two']) w.planned.plans.set(id, { facts: taskFacts(id) })
    const recording = recordingStore(w.store)
    recording.replace('write', async () => {
      throw new Error('the database went away')
    })
    const projector = createProjector({
      sources: w.sources,
      store: recording.store,
      assemblers: w.planned.assemblers,
      clock: w.clock.now,
    })
    await w.store.mark(
      ['one', 'two'].map((unitId) => ({
        unitId,
        unitKind: 'task' as const,
        reason: 'transition' as const,
      })),
      T0,
    )
    w.clock.advance(5_000)
    const claimed = await w.store.claim({
      owner: 'test-slice',
      now: w.clock.now(),
      leaseMs: 60_000,
      throttleMs: 2_000,
      live: 100,
      background: 100,
    })
    await expect(projector.project(claimed)).rejects.toThrow('the database went away')
    for (const id of ['one', 'two'])
      expect(await unitOfDb(harness.db, id)).toMatchObject({ failures: 0, failureState: null })
  })

  // Takeover review (2026-12-02), D-F2: the archive must know which case a host task serves
  // before that case has a reference to it (`rfc633-task-archive-statistics`).
  test('a host task’s row names the case it serves; a task of a retired kind names none', async () => {
    const w = world(harness, {
      hostTasks: [
        {
          roundId: 'round-1',
          taskId: 'host',
          caseId: 'case-1',
          ownerUserId: 'alice',
          startedAt: T0,
          status: 'done',
          finishedAt: T0 + HOUR,
        },
        {
          roundId: 'round-2',
          taskId: 'retired',
          subjectKind: 'code-round',
          ownerUserId: 'dave',
          startedAt: T0 - HOUR,
          status: 'failed',
          finishedAt: T0,
        },
      ],
    })
    await w.store.mark(
      [
        { unitId: 'host', unitKind: 'task', reason: 'live' },
        { unitId: 'retired', unitKind: 'task', reason: 'transition' },
      ],
      T0,
    )
    await drain(w)
    expect(await unitOfDb(harness.db, 'host')).toMatchObject({
      rowState: 'non-unit',
      subjectId: 'case-1',
      type: null,
    })
    expect(await unitOfDb(harness.db, 'retired')).toMatchObject({
      rowState: 'non-unit',
      subjectId: null,
    })
    const { rows } = await w.store.readiness(['host', 'retired'])
    expect(rows.get('host')?.hostCaseId).toBe('case-1')
    expect(rows.get('retired')?.hostCaseId).toBeNull()
  })

  test('a unit’s calls are placed one by one, and its alerts kept', async () => {
    const w = world(harness, {
      tasks: [workflowTask('unit')],
      callRows: [
        callRow({ id: 'call-run', taskId: 'unit', nodeRunId: 'nr-1', startedAt: T0 + 1 }),
        callRow({ id: 'call-free', taskId: 'unit', startedAt: T0 + 2 }),
        callRow({
          id: 'call-system',
          taskId: 'unit',
          purpose: 'system',
          systemKind: 'commit',
          startedAt: T0 + 3,
        }),
        callRow({ id: 'call-elsewhere', taskId: 'another', startedAt: T0 + 4 }),
      ],
      alerts: [alertRow({ id: 'alert-1', taskId: 'unit', detectedAt: T0 + 5 })],
    })
    w.planned.plans.set('unit', {
      facts: taskFacts('unit', { runs: [runOf({ id: 'nr-1', stageKey: 'design' })] }),
    })
    await w.store.mark([{ unitId: 'unit', unitKind: 'task', reason: 'transition' }], T0)
    await drain(w)
    const rows = await factsOfDb(harness.db, 'unit')
    const place = (callId: string) =>
      rows.find((row) => row.kind === 'call-place' && row.rowKey === callId)
    expect(
      rows
        .filter((row) => row.kind === 'call-place')
        .map((row) => row.rowKey)
        .sort(),
    ).toEqual(['call-free', 'call-run', 'call-system'])
    expect(place('call-run')).toMatchObject({
      kRef: 'call-run',
      kSourceTask: 'unit',
      kStage: 'design',
      kCause: 'first',
      kRun: 'nr-1',
      kNodeRun: 'nr-1',
    })
    expect(place('call-free')).toMatchObject({
      kStage: 'unattributed',
      kCause: 'first',
      kRun: null,
    })
    expect(place('call-system')).toMatchObject({
      kStage: 'system:other',
      kCause: 'system',
      kSystem: 'commit',
    })
    expect(rows.find((row) => row.kind === 'alert')).toMatchObject({
      rowKey: 'alert-1',
      kSourceTask: 'unit',
      kStatus: 'open',
      tStart: T0 + 5,
      tEnd: null,
    })
  })

  test('final: an ended task at once; a case only once its lifecycle events are published; a reopening clears it', async () => {
    const w = world(harness, {
      tasks: [workflowTask('unit')],
      cases: [
        {
          row: caseRow({
            caseId: 'case-1',
            state: 'terminal',
            terminalKind: 'completed',
            createdAt: T0,
            terminalAt: T0 + HOUR,
          }),
        },
      ],
      pendingOutboxCases: ['case-1'],
    })
    w.planned.plans.set('unit', { facts: taskFacts('unit') })
    w.planned.plans.set('case-1', { facts: caseFacts('case-1') })
    await w.store.mark(
      [
        { unitId: 'unit', unitKind: 'task', reason: 'transition' },
        { unitId: 'case-1', unitKind: 'case', reason: 'transition' },
      ],
      T0,
    )
    await drain(w)
    expect((await unitOfDb(harness.db, 'unit')).finalAt).not.toBeNull()
    expect(await unitOfDb(harness.db, 'case-1')).toMatchObject({
      rowState: 'projected',
      finalAt: null,
    })

    // The outbox is published: the next projection of the case is final.
    w.data.pendingOutboxCases = []
    await w.store.mark(
      [{ unitId: 'case-1', unitKind: 'case', reason: 'transition' }],
      w.clock.now(),
    )
    await drain(w)
    expect((await unitOfDb(harness.db, 'case-1')).finalAt).not.toBeNull()

    // Retried: the task has not ended any more.
    w.planned.plans.set('unit', {
      facts: factsOf({
        unit: unitOf({
          id: 'unit',
          taskId: 'unit',
          status: 'active',
          startedAt: T0,
          endedAt: null,
        }),
      }),
    })
    await w.store.mark([{ unitId: 'unit', unitKind: 'task', reason: 'transition' }], w.clock.now())
    await drain(w)
    expect((await unitOfDb(harness.db, 'unit')).finalAt).toBeNull()
  })

  test('a case keeps the rows and the usage of a host task archived since', async () => {
    const w = world(harness, { cases: [{ row: caseRow({ caseId: 'case-1', createdAt: T0 }) }] })
    const hostSlice = (host: string, calls: number) =>
      callOf({
        stageKey: `item-${host}`,
        calls,
        endedCalls: calls,
        tokenClasses: tokens(calls * 10),
        withoutRun: { taskId: host, purpose: 'task', systemKind: null },
      })
    const sourceTaskOfRow = (row: ProjectedFactRow) =>
      row.kind === 'call-slice'
        ? ((row.jExtra as { withoutRun?: { taskId: string } } | null)?.withoutRun?.taskId ?? null)
        : null
    w.planned.plans.set('case-1', {
      facts: caseFacts('case-1', {
        usage: [hostSlice('host-a', 2), hostSlice('host-b', 1)],
        usageTaskIds: ['host-a', 'host-b'],
      }),
      hostTaskIds: ['host-a', 'host-b'],
      sourceTaskOfRow,
    })
    await w.store.mark([{ unitId: 'case-1', unitKind: 'case', reason: 'transition' }], T0)
    await drain(w)
    expect(await unitOfDb(harness.db, 'case-1')).toMatchObject({ calls: 3, tokInput: 30 })

    await harness.session.transaction(async (tx) => {
      await w.store.markArchivedInTx(tx, ['host-a'], w.clock.now())
    })
    // The host's facts left with its task rows.
    w.planned.plans.set('case-1', {
      facts: caseFacts('case-1', { usage: [hostSlice('host-b', 2)], usageTaskIds: ['host-b'] }),
      hostTaskIds: ['host-b'],
      sourceTaskOfRow,
    })
    await w.store.mark(
      [{ unitId: 'case-1', unitKind: 'case', reason: 'transition' }],
      w.clock.now(),
    )
    await drain(w)
    expect(await unitOfDb(harness.db, 'case-1')).toMatchObject({
      calls: 4,
      tokInput: 40,
      hasArchivedHosts: true,
    })
    const rows = await factsOfDb(harness.db, 'case-1')
    expect(
      rows.find((row) => row.kind === 'call-slice' && row.kSourceTask === 'host-a')?.nCalls,
    ).toBe(2)
    expect(
      rows.find((row) => row.kind === 'call-slice' && row.kSourceTask === 'host-b')?.nCalls,
    ).toBe(2)
    expect(rows.find((row) => row.kind === 'host-ref' && row.rowKey === 'host-a')?.kStatus).toBe(
      'archived',
    )
  })

  test('an archived unit stays as it was when it is marked again', async () => {
    const w = world(harness, { tasks: [workflowTask('unit')] })
    w.planned.plans.set('unit', {
      facts: taskFacts('unit', { usage: [callOf({ tokenClasses: tokens(10) })] }),
    })
    await w.store.mark([{ unitId: 'unit', unitKind: 'task', reason: 'transition' }], T0)
    await drain(w)
    const before = await factKeysOfDb(harness.db, 'unit')
    await harness.session.transaction(async (tx) => {
      await w.store.markArchivedInTx(tx, ['unit'], w.clock.now())
    })
    // The age review and an explicit retry both come back to it.
    w.planned.plans.set('unit', {
      facts: taskFacts('unit', { usage: [callOf({ calls: 5, tokenClasses: tokens(99) })] }),
    })
    await w.store.mark([{ unitId: 'unit', unitKind: 'task', reason: 'review' }], w.clock.now())
    const run = await drain(w)
    expect(run.written).toBe(0)
    const state = await unitOfDb(harness.db, 'unit')
    expect(state).toMatchObject({ rowState: 'projected', calls: 1, tokInput: 10 })
    expect(state.archivedAt).not.toBeNull()
    expect(waiting(state)).toBe(false)
    expect(await factKeysOfDb(harness.db, 'unit')).toEqual(before)
  })
})

describeEachProvider('RFC-633 projection pipeline — the deletion participant', (harness) => {
  function deletionWorld() {
    const w = world(harness, {
      tasks: [workflowTask('parent'), workflowTask('child', { subjectId: 'wf-2' })],
      descendants: [
        { unitTaskId: 'parent', taskId: 'child', callNodeId: null, callNodeRunId: null },
      ],
    })
    w.planned.plans.set('parent', {
      facts: taskFacts('parent', {
        invoked: [invokedOf({ taskId: 'child', stageKey: 'call' })],
        gates: [
          gateOf({
            stageKey: 'call',
            inherited: true,
            childTaskId: 'child',
            instanceKey: 'child-review',
          }),
        ],
      }),
    })
    w.planned.plans.set('child', {
      facts: factsOf({
        unit: unitOf({
          id: 'child',
          taskId: 'child',
          subjectId: 'wf-2',
          startedAt: T0,
          endedAt: T0 + HOUR,
        }),
      }),
    })
    const frames: ObservationWsMessage[] = []
    const projection = createObservationProjection({
      work: openApplicationWork(),
      rounds: uncheckedRounds,
      db: harness.db,
      sources: w.sources,
      store: w.store,
      assemblers: w.planned.assemblers,
      clock: w.clock.now,
      isolation: harness.capabilities.isolation,
      owner: 'test',
      report: (error) => {
        throw error
      },
    })
    projection.frames.subscribe((frame) => {
      frames.push(frame)
    })
    return { w, projection, frames }
  }

  async function projectTree(w: World) {
    await w.store.mark(
      [
        { unitId: 'parent', unitKind: 'task', reason: 'transition' },
        { unitId: 'child', unitKind: 'task', reason: 'transition' },
      ],
      T0,
    )
    await drain(w)
  }

  test('inside the deletion transaction the tombstone and the references; after the commit the versions and a frame', async () => {
    const { w, projection, frames } = deletionWorld()
    await projectTree(w)
    expect(await factKeysOfDb(harness.db, 'parent')).toContain('invoked/child')
    expect((await unitOfDb(harness.db, 'parent')).finalAt).not.toBeNull()

    await harness.session.transaction(async (tx) => {
      await projection.deletion.deletedInTx(tx, { taskIds: ['child'], ancestorTaskIds: ['parent'] })
    })
    projection.deletion.afterDeletedCommit(['child'])

    expect(await unitOfDb(harness.db, 'child')).toMatchObject({ rowState: 'tombstone' })
    expect(await factKeysOfDb(harness.db, 'child')).toEqual([])
    const parentKeys = await factKeysOfDb(harness.db, 'parent')
    expect(
      parentKeys.filter((key) => key.startsWith('invoked/') || key.startsWith('gate-round/')),
    ).toEqual([])
    const parent = await unitOfDb(harness.db, 'parent')
    expect(parent.dirtyReason).toBe('transition')
    expect(waiting(parent)).toBe(true)

    const changed = await eventually(
      async () => frames.filter((frame) => frame.type === 'observation.changed'),
      (list) => list.length > 0,
      { what: 'the changed frame of the deletion' },
    )
    expect(changed[0]).toMatchObject({ type: 'observation.changed' })
    const scopes = (changed[0] as Extract<ObservationWsMessage, { type: 'observation.changed' }>)
      .changed
    expect(scopes.map((item) => item.scope).sort()).toEqual([
      'all',
      'capability:workflow:wf-2',
      'type:workflow',
    ])
    expect(Object.fromEntries(await w.store.versions())).toMatchObject({
      'capability:workflow:wf-2': 1,
    })

    // The parent finalised before: projected again without the child, it stays final.
    w.planned.plans.set('parent', { facts: taskFacts('parent') })
    w.data.tasks = w.data.tasks.filter((task) => task.row.taskId !== 'child')
    w.data.descendants = []
    await drain(w)
    const after = await unitOfDb(harness.db, 'parent')
    expect(waiting(after)).toBe(false)
    expect(after.finalAt).not.toBeNull()
    expect(
      (await factKeysOfDb(harness.db, 'parent')).some((key) => key.startsWith('invoked/')),
    ).toBe(false)
  }, 30_000)

  test('a deletion that rolls back leaves the statistics and tells no page', async () => {
    const { w, projection, frames } = deletionWorld()
    await projectTree(w)
    await expect(
      harness.session.transaction(async (tx) => {
        await projection.deletion.deletedInTx(tx, {
          taskIds: ['child'],
          ancestorTaskIds: ['parent'],
        })
        throw new Error('the deletion failed')
      }),
    ).rejects.toThrow('the deletion failed')
    expect((await unitOfDb(harness.db, 'child')).rowState).toBe('projected')
    expect(await factKeysOfDb(harness.db, 'parent')).toContain('invoked/child')
    expect(waiting(await unitOfDb(harness.db, 'parent'))).toBe(false)
    expect(frames).toEqual([])
  })

  test('a deleted host task: its case is marked, the host’s rows go, its reference stays deleted', async () => {
    const { w, projection } = deletionWorld()
    w.data.cases.push({ row: caseRow({ caseId: 'case-1', createdAt: T0 }) })
    const sourceTaskOfRow = (row: ProjectedFactRow) =>
      row.kind === 'call-slice'
        ? ((row.jExtra as { withoutRun?: { taskId: string } } | null)?.withoutRun?.taskId ?? null)
        : null
    w.planned.plans.set('case-1', {
      facts: caseFacts('case-1', {
        usage: [
          callOf({
            stageKey: 'item',
            calls: 2,
            endedCalls: 2,
            withoutRun: { taskId: 'host', purpose: 'task', systemKind: null },
          }),
        ],
        usageTaskIds: ['host'],
      }),
      hostTaskIds: ['host'],
      sourceTaskOfRow,
    })
    await w.store.mark([{ unitId: 'case-1', unitKind: 'case', reason: 'transition' }], T0)
    await drain(w)
    expect((await unitOfDb(harness.db, 'case-1')).calls).toBe(2)

    await harness.session.transaction(async (tx) => {
      await projection.deletion.deletedInTx(tx, { taskIds: ['host'], ancestorTaskIds: [] })
    })
    projection.deletion.afterDeletedCommit(['host'])
    const marked = await unitOfDb(harness.db, 'case-1')
    expect(marked).toMatchObject({ unitKind: 'case', dirtyReason: 'transition' })
    expect(waiting(marked)).toBe(true)
    expect((await factsOfDb(harness.db, 'case-1')).some((row) => row.kSourceTask === 'host')).toBe(
      false,
    )

    // Its facts are gone with it; the case is projected again without them.
    w.planned.plans.set('case-1', {
      facts: caseFacts('case-1'),
      hostTaskIds: ['host'],
      sourceTaskOfRow,
    })
    await drain(w)
    expect((await unitOfDb(harness.db, 'case-1')).calls).toBe(0)
    expect(
      (await factsOfDb(harness.db, 'case-1')).find(
        (row) => row.kind === 'host-ref' && row.rowKey === 'host',
      )?.kStatus,
    ).toBe('deleted')
  }, 30_000)
})

describeEachProvider('RFC-633 projection pipeline — the archive readiness rule', (harness) => {
  const clock = handClock(T0)
  const tree = (
    rootTaskId: string,
    taskIds: readonly string[],
    lastFinishedAt = T0 - DAY_MS,
  ): ObservationArchiveTree => ({
    rootTaskId,
    taskIds,
    lastFinishedAt,
  })

  async function seedTrees() {
    const db = harness.db
    const projectedAfterEnd = {
      dirtySeq: 1,
      projectedSeq: 1,
      terminalAt: T0 - DAY_MS,
      lastProjectedAt: T0 - DAY_MS + 1,
    }
    await seedUnitRow(db, { unitId: 'ready-1', ...projectedAfterEnd })
    await seedUnitRow(db, { unitId: 'ready-2', ...projectedAfterEnd })
    await seedUnitRow(db, { unitId: 'waiting-1', ...projectedAfterEnd })
    await seedUnitRow(db, {
      ...projectedAfterEnd,
      unitId: 'waiting-2',
      dirtySeq: 2,
      dirtyReason: 'live',
      dirtyFirstAt: T0,
    })
    await seedUnitRow(db, {
      ...projectedAfterEnd,
      unitId: 'before-end',
      lastProjectedAt: T0 - DAY_MS - 1,
    })
    await seedUnitRow(db, { ...projectedAfterEnd, unitId: 'interrupted', status: 'interrupted' })
    await seedUnitRow(db, {
      ...projectedAfterEnd,
      unitId: 'given-up',
      dirtySeq: 7,
      projectedSeq: 7,
      failures: 5,
      failureState: 'failed',
      lastProjectedAt: T0 - 3 * DAY_MS,
    })
    // Host tasks of cases: ready when the case's projection is current, ended or not.
    const activeCase = {
      unitKind: 'case' as const,
      type: 'digital-employee' as const,
      subjectId: 'emp-1',
      status: 'active' as const,
    }
    await seedUnitRow(db, {
      unitId: 'case-current',
      ...activeCase,
      dirtySeq: 3,
      projectedSeq: 3,
      lastProjectedAt: T0,
    })
    await seedUnitRow(db, {
      unitId: 'case-waiting',
      ...activeCase,
      dirtySeq: 4,
      projectedSeq: 3,
      dirtyReason: 'live',
      lastProjectedAt: T0,
    })
    for (const [caseId, host] of [
      ['case-current', 'host-current'],
      ['case-waiting', 'host-waiting'],
    ] as const)
      await seedFactRow(db, {
        unitId: caseId,
        kind: 'host-ref',
        rowKey: host,
        kRef: host,
        kStatus: 'present',
        type: 'digital-employee',
        capability: 'emp-1',
      })
  }

  const trees = () => [
    tree('ready-1', ['ready-1', 'ready-2']),
    tree('waiting-1', ['waiting-1', 'waiting-2']),
    tree('before-end', ['before-end']),
    tree('interrupted', ['interrupted']),
    tree('given-up', ['given-up']),
    tree('host-current', ['host-current']),
    tree('host-waiting', ['host-waiting']),
    // Never projected: inside retention it would be lost; before it, it never counted.
    tree('never', ['never']),
    tree('ancient', ['ancient'], T0 - 400 * DAY_MS),
  ]

  test('a tree is ready when every task is terminal and current; the others are marked to be projected first', async () => {
    await seedTrees()
    const store = createProjectionStore(harness.db)
    const participant = createArchiveParticipant({ store, clock: clock.now })
    const notReady = await participant.notReadyRoots(harness.db, trees(), { preview: false })
    expect([...notReady].sort()).toEqual(['before-end', 'host-waiting', 'never', 'waiting-1'])

    // The marks: archive where nothing more urgent waits.
    expect(await unitOfDb(harness.db, 'before-end')).toMatchObject({ dirtyReason: 'archive' })
    expect(waiting(await unitOfDb(harness.db, 'before-end'))).toBe(true)
    expect(await unitOfDb(harness.db, 'waiting-2')).toMatchObject({ dirtyReason: 'live' })
    expect(await unitOfDb(harness.db, 'case-waiting')).toMatchObject({
      unitKind: 'case',
      dirtyReason: 'live',
    })
    expect(await unitOfDb(harness.db, 'never')).toMatchObject({
      rowState: 'placeholder',
      dirtyReason: 'archive',
    })
    expect(await unitState(harness.db, 'ancient')).toBeNull()
    expect(waiting(await unitOfDb(harness.db, 'ready-1'))).toBe(false)
    expect(waiting(await unitOfDb(harness.db, 'interrupted'))).toBe(false)
    expect(waiting(await unitOfDb(harness.db, 'case-current'))).toBe(false)
  })

  test('a preview only looks: the same answer, no mark', async () => {
    await seedTrees()
    const participant = createArchiveParticipant({
      store: createProjectionStore(harness.db),
      clock: clock.now,
    })
    const notReady = await participant.notReadyRoots(harness.db, trees(), { preview: true })
    expect([...notReady].sort()).toEqual(['before-end', 'host-waiting', 'never', 'waiting-1'])
    expect(waiting(await unitOfDb(harness.db, 'before-end'))).toBe(false)
    expect(await unitState(harness.db, 'never')).toBeNull()
  })

  test('a root left out is archivable on the next round, once its archive mark is projected', async () => {
    const w = world(harness, {
      tasks: [
        workflowTask('stale', {
          status: 'done',
          startedAt: T0 - 2 * DAY_MS,
          finishedAt: T0 - DAY_MS,
        }),
      ],
    })
    w.planned.plans.set('stale', { facts: taskFacts('stale') })
    const participant = createArchiveParticipant({ store: w.store, clock: w.clock.now })
    const round = () =>
      participant.notReadyRoots(harness.db, [tree('stale', ['stale'])], { preview: false })
    expect([...(await round())]).toEqual(['stale'])
    // The drain loop gives the archive marks their share of every slice.
    await drain(w)
    expect(await unitOfDb(harness.db, 'stale')).toMatchObject({
      rowState: 'projected',
      terminalAt: T0 - DAY_MS,
    })
    expect([...(await round())]).toEqual([])

    await harness.session.transaction(async (tx) => {
      await participant.markArchivedInTx(tx, ['stale'])
    })
    expect((await unitOfDb(harness.db, 'stale')).archivedAt).toBe(w.clock.now())
  })
})

describe('RFC-633 the hint merger (design §2.3)', () => {
  function recordingMarks() {
    const calls: { taskIds: string[]; caseIds: string[]; reason: string }[] = []
    let fail = 0
    const marks: MarkCommands = {
      async mark(change, reason) {
        if (fail > 0) {
          fail--
          throw new Error('the database is frozen')
        }
        // As the real commands: nothing to mark is no write.
        if ((change.taskIds ?? []).length === 0 && (change.caseIds ?? []).length === 0) return
        calls.push({
          taskIds: [...(change.taskIds ?? [])].sort(),
          caseIds: [...(change.caseIds ?? [])].sort(),
          reason,
        })
      },
    }
    return { marks, calls, failNext: () => void fail++ }
  }

  test('hints are merged in memory and written per flush: transition first, an id heard both ways once, as transition', async () => {
    const { marks, calls } = recordingMarks()
    const merger = createHintMerger({
      marks,
      report: (error) => {
        throw error
      },
    })
    merger.sink.changed({ taskIds: ['a'], urgency: 'live' })
    merger.sink.changed({ taskIds: ['a', 'b'], urgency: 'transition' })
    merger.sink.changed({ caseIds: ['case-1'] })
    merger.sink.changed({ taskIds: ['c'] })
    merger.sink.changed({ taskIds: ['c'], urgency: 'live' })
    expect(calls).toEqual([])
    expect(merger.pending()).toBe(true)
    await merger.flush()
    expect(calls).toEqual([
      { taskIds: ['a', 'b'], caseIds: [], reason: 'transition' },
      { taskIds: ['c'], caseIds: ['case-1'], reason: 'live' },
    ])
    expect(merger.pending()).toBe(false)
    await merger.flush()
    expect(calls).toHaveLength(2)
  })

  test('a write that fails puts the ids back for the next flush and fails that flush, never the write site', async () => {
    const { marks, calls, failNext } = recordingMarks()
    const merger = createHintMerger({
      marks,
      report: (error) => {
        throw error
      },
    })
    failNext()
    merger.sink.changed({ taskIds: ['a'], urgency: 'transition' })
    // RFC-747: the flush is the merger's round; it used to report the error and end like one that worked.
    await expect(merger.flush()).rejects.toThrow('the database is frozen')
    expect(merger.pending()).toBe(true)
    expect(await merger.flush()).toBeUndefined()
    expect(calls).toEqual([{ taskIds: ['a'], caseIds: [], reason: 'transition' }])
  })

  test('RFC-747: marks that work do not hide a usage write that failed, not even while its second has not passed', async () => {
    const { marks, calls } = recordingMarks()
    const clock = handClock(T0)
    let versions: 'broken' | 'good' = 'broken'
    const moved: string[][] = []
    const merger = createHintMerger({
      marks,
      clock: clock.now,
      report: (error) => {
        throw error
      },
      async usageMoved(tasks) {
        if (versions === 'broken') throw new Error('versions unavailable')
        moved.push([...tasks])
      },
    })
    merger.sink.changed({ taskIds: ['a'], urgency: 'usage' })
    merger.sink.changed({ taskIds: ['b'], urgency: 'transition' })
    await expect(merger.flush()).rejects.toThrow('versions unavailable')
    // The marks were written all the same.
    expect(calls).toEqual([{ taskIds: ['b'], caseIds: [], reason: 'transition' }])

    clock.advance(USAGE_VERSION_MS / 2)
    merger.sink.changed({ taskIds: ['c'], urgency: 'transition' })
    expect(await merger.flush()).toBe('not-due')
    expect(calls).toHaveLength(2)

    versions = 'good'
    clock.advance(USAGE_VERSION_MS / 2)
    expect(await merger.flush()).toBeUndefined()
    expect(moved).toEqual([['a']])
    // Nothing failed any more: holding the next ones back for a second is no failure.
    merger.sink.changed({ taskIds: ['d'], urgency: 'usage' })
    expect(await merger.flush()).toBeUndefined()
  })

  test('RFC-747: a flush in which the usage and the marks both failed fails with the first of the two', async () => {
    const { marks, failNext } = recordingMarks()
    const merger = createHintMerger({
      marks,
      clock: handClock(T0).now,
      report: (error) => {
        throw error
      },
      async usageMoved() {
        throw new Error('versions unavailable')
      },
    })
    failNext()
    merger.sink.changed({ taskIds: ['a'], urgency: 'usage' })
    merger.sink.changed({ taskIds: ['b'], urgency: 'transition' })
    await expect(merger.flush()).rejects.toThrow('versions unavailable')
    expect(merger.pending()).toBe(true)
  })

  test('two flushes at once write each hint once', async () => {
    const calls: string[] = []
    const gate = deferred()
    const merger = createHintMerger({
      marks: {
        async mark(change, reason) {
          await gate.promise
          calls.push(`${reason}:${[...(change.taskIds ?? [])].join(',')}`)
        },
      },
      report: (error) => {
        throw error
      },
    })
    merger.sink.changed({ taskIds: ['a'], urgency: 'transition' })
    const first = merger.flush()
    const second = merger.flush()
    gate.resolve()
    await Promise.all([first, second])
    expect(calls).toEqual(['transition:a', 'live:'])
  })

  test('running calls’ usage moves versions at most once a second, platform calls too, and marks no unit', async () => {
    const { marks, calls } = recordingMarks()
    const clock = handClock(T0)
    const moved: { tasks: string[]; platform: boolean }[] = []
    let failUsage = false
    const merger = createHintMerger({
      marks,
      clock: clock.now,
      report: (error) => {
        throw error
      },
      async usageMoved(tasks, platform) {
        if (failUsage) {
          failUsage = false
          throw new Error('versions unavailable')
        }
        moved.push({ tasks: [...tasks].sort(), platform })
      },
    })
    merger.sink.changed({ taskIds: ['a'], urgency: 'usage' })
    expect(merger.pending()).toBe(false)
    await merger.flush()
    expect(moved).toEqual([{ tasks: ['a'], platform: false }])

    clock.advance(USAGE_VERSION_MS / 2)
    merger.sink.changed({ taskIds: ['b'], urgency: 'usage' })
    await merger.flush()
    expect(moved).toHaveLength(1)
    clock.advance(USAGE_VERSION_MS / 2)
    await merger.flush()
    expect(moved[1]).toEqual({ tasks: ['b'], platform: false })

    clock.advance(USAGE_VERSION_MS)
    merger.sink.changed({ platform: true, urgency: 'usage' })
    await merger.flush()
    expect(moved[2]).toEqual({ tasks: [], platform: true })

    // A failure keeps what moved for the next second.
    clock.advance(USAGE_VERSION_MS)
    failUsage = true
    merger.sink.changed({ taskIds: ['c'], urgency: 'usage' })
    await expect(merger.flush()).rejects.toThrow('versions unavailable')
    clock.advance(USAGE_VERSION_MS)
    await merger.flush()
    expect(moved[3]).toEqual({ tasks: ['c'], platform: false })
    expect(calls).toEqual([])
  })
})

describeEachProvider(
  'RFC-633 projection pipeline — usage moves the versions of the scopes holding the calls',
  (harness) => {
    test('the scopes of the task’s unit and of every unit holding it move; a platform call moves `all`; no unit waits', async () => {
      await seedUnitRow(harness.db, { unitId: 'child', subjectId: 'wf-2' })
      await seedUnitRow(harness.db, { unitId: 'parent', subjectId: 'wf-1' })
      await seedFactRow(harness.db, {
        unitId: 'parent',
        kind: 'invoked',
        rowKey: 'child',
        kRef: 'child',
      })
      await seedUnitRow(harness.db, {
        unitId: 'case-1',
        unitKind: 'case',
        type: 'digital-employee',
        subjectId: 'emp-1',
      })
      await seedFactRow(harness.db, {
        unitId: 'case-1',
        kind: 'host-ref',
        rowKey: 'host',
        kRef: 'host',
        kStatus: 'present',
        type: 'digital-employee',
        capability: 'emp-1',
      })
      const w = world(harness)
      const projection = createObservationProjection({
        work: openApplicationWork(),
        rounds: uncheckedRounds,
        db: harness.db,
        sources: w.sources,
        store: w.store,
        assemblers: w.planned.assemblers,
        clock: w.clock.now,
        isolation: harness.capabilities.isolation,
        owner: 'test',
        report: (error) => {
          throw error
        },
      })
      const versions = async () => Object.fromEntries(await w.store.versions())
      const merger = projection.instanceJobs.hintMerger
      const mergerTurn = async () => {
        merger.start()
        await merger.stop()
      }

      projection.factChanges.changed({ taskIds: ['child'], urgency: 'usage' })
      await mergerTurn()
      expect(await versions()).toEqual({
        all: 1,
        'type:workflow': 1,
        'capability:workflow:wf-1': 1,
        'capability:workflow:wf-2': 1,
      })

      w.clock.advance(USAGE_VERSION_MS)
      projection.factChanges.changed({ platform: true, urgency: 'usage' })
      await mergerTurn()
      expect((await versions()).all).toBe(2)
      expect((await versions())['type:workflow']).toBe(1)

      // Within the second: held until it has passed.
      projection.factChanges.changed({ taskIds: ['host'], urgency: 'usage' })
      await mergerTurn()
      expect((await versions())['capability:digital-employee:emp-1']).toBeUndefined()
      w.clock.advance(USAGE_VERSION_MS)
      await mergerTurn()
      expect(await versions()).toMatchObject({
        all: 3,
        'type:digital-employee': 1,
        'capability:digital-employee:emp-1': 1,
      })

      for (const id of ['child', 'parent', 'case-1'])
        expect(waiting(await unitOfDb(harness.db, id))).toBe(false)
    })
  },
)
