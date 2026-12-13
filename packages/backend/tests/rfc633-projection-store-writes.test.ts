// RFC-633 §14 items 3–4 (design/RFC-633-observability-complete-live-statistics/design.md §4 steps
// 4–7, §3.7, §2.2 #7, §7.2, §7.3) — what the statistics projection's store writes for a slice of
// claimed units, on both engines.
//
// Why this test exists: the write is where a projection can lose an update (clearing a mark that
// moved while the unit was read), bring a deleted unit back (a projection that read the task
// before the deletion), overwrite the only record of an archived unit or of a case's archived host
// task, or rewrite every row of every unit every few seconds. This file locks:
//   - only rows that changed are written (§3.7): the same projection again writes no fact row, a
//     changed row is rewritten alone; rows of the two views of §2.2 #7 are told apart by variant;
//   - §4 step 4: the mark is cleared by compare-and-set on the claimed sequence — a mark that lands
//     during the projection keeps the unit waiting, from the moment of the claim;
//   - §4 step 6: `final_at` only for an ended unit whose sequence still matched, kept by later final
//     projections, cleared by a reopening;
//   - §4 step 7: failures count up to `PROJECTION_FAILURE_LIMIT`, then the unit is given up with its
//     last rows kept and its mark cleared; a new signal retries it; a success resets it;
//   - §4 step 4.1 / §7: an archived or deleted unit is never written again (the lock step skips it),
//     whether the archive or deletion came before or during the projection — on PostgreSQL the
//     write waits for the deletion's row lock and then sees the tombstone (READ COMMITTED);
//   - tombstone and non-unit outcomes; §7.3: a case's archived host rows are kept as they are and
//     host references keep their archived or deleted state.
import { afterEach, expect, test } from 'bun:test'

import type { ClaimedUnit } from '@/modules/run-observability/application/projection/ports'
import { nonUnitRow } from '@/modules/run-observability/domain/projection/flatten'
import type {
  ProjectedFactRow,
  ProjectedUnit,
} from '@/modules/run-observability/domain/projection/rows'
import { unitNumbers } from '@/modules/run-observability/domain/process/unitSummary'
import {
  PROJECTION_FAILURE_BACKOFF_MS,
  PROJECTION_FAILURE_LIMIT,
  createProjectionStore,
} from '@/modules/run-observability/infrastructure/projection/projectionStore'
import { describeEachProvider, type ProviderHarness } from './helpers/eachProvider'
import {
  T0,
  factKeysOfDb,
  factsOfDb,
  mark,
  projectedOf,
  projectedOutcome,
  unitOfDb,
  viewersOfDb,
  waiting,
} from './helpers/rfc633ProjectionFixtures'
import { callOf, execOf, factsOf, tokens, unitOf, wrapperOf } from './helpers/rfc630ProcessBuilders'
import type { StatementRecording } from './helpers/statementRecorder'

const claimInput = (now: number) => ({
  owner: 'slice',
  now,
  leaseMs: 60_000,
  throttleMs: 2_000,
  live: 50,
  background: 50,
})

/** Statements that wrote the fact table. */
const FACT_WRITE =
  /^\s*(?:insert\s+into|delete\s+from|update)\s+(?:"[^"]+"\.)?"observation_unit_facts"/i
const VIEWER_WRITE =
  /^\s*(?:insert\s+into|delete\s+from|update)\s+(?:"[^"]+"\.)?"observation_unit_viewers"/i
const UNIT_LOCK =
  /^\s*(?:update\s+(?:"[^"]+"\.)?"observation_units"|select\s+1\s+from\s+(?:"[^"]+"\.)?"observation_units".*for\s+update)/i

const openRecordings: StatementRecording[] = []
afterEach(() => {
  for (const recording of openRecordings.splice(0)) recording.stop()
})

async function recorded<T>(
  harness: ProviderHarness,
  run: () => Promise<T>,
): Promise<{ readonly result: T; readonly recording: StatementRecording }> {
  const recording = harness.recordStatements()
  openRecordings.push(recording)
  try {
    return { result: await run(), recording }
  } finally {
    recording.stop()
  }
}

const writesOf = (recording: StatementRecording, pattern: RegExp) =>
  recording.dispatched.filter((statement) => pattern.test(statement.sql))

const VIEWERS = [
  { userId: 'alice', role: 'owner' as const },
  { userId: 'carol', role: 'collaborator' as const },
]

/** A succeeded workflow unit `u` with two wrappers and one call. */
function unitFacts(over: { readonly secondRounds?: number; readonly id?: string } = {}) {
  const id = over.id ?? 'u'
  return factsOf({
    unit: unitOf({ id, taskId: id }),
    wrappers: [
      wrapperOf({ id: 'w-one', stageKey: 'loop-one', rounds: 2 }),
      wrapperOf({ id: 'w-two', stageKey: 'loop-two', rounds: over.secondRounds ?? 3 }),
    ],
    usage: [callOf({ tokenClasses: tokens(40), costNano: 400 })],
  })
}

const projectedUnit = (over: { readonly secondRounds?: number; readonly id?: string } = {}) =>
  projectedOf(unitFacts(over), { viewers: VIEWERS })

/** Mark, claim and write one projection of `unitId`; the claim's view of the unit is returned. */
async function project(
  harness: ProviderHarness,
  projected: ProjectedUnit,
  at: number,
  over: { readonly final?: boolean; readonly keep?: readonly string[] } = {},
): Promise<ClaimedUnit> {
  const store = createProjectionStore(harness.db)
  const unitId = projected.unit.unitId
  await store.mark([mark(unitId, 'transition', projected.unit.unitKind)], at)
  const claimed = (await store.claim(claimInput(at + 1))).find((unit) => unit.unitId === unitId)
  if (claimed === undefined) throw new Error(`${unitId} was not claimed`)
  await store.write([projectedOutcome(claimed, projected, { snapshotAt: at + 2, ...over })], at + 3)
  return claimed
}

async function claimOne(
  harness: ProviderHarness,
  unitId: string,
  at: number,
): Promise<ClaimedUnit> {
  const claimed = (await createProjectionStore(harness.db).claim(claimInput(at))).find(
    (unit) => unit.unitId === unitId,
  )
  if (claimed === undefined) throw new Error(`${unitId} was not claimed`)
  return claimed
}

describeEachProvider('RFC-633 projection store — writing a projection', (harness) => {
  test('the first projection writes the unit’s numbers, its rows and its viewers', async () => {
    const store = createProjectionStore(harness.db)
    const projected = projectedUnit()
    await store.mark([mark('u', 'transition')], T0)
    const [claimed] = await store.claim(claimInput(T0 + 1))
    const result = await store.write(
      [projectedOutcome(claimed!, projected, { snapshotAt: T0 + 2, fingerprint: 'fp-1' })],
      T0 + 3,
    )
    expect({ written: result.written, failed: result.failed }).toEqual({ written: 1, failed: 0 })
    expect([...result.changedScopes].sort()).toEqual([
      'all',
      'capability:workflow:wf-1',
      'type:workflow',
    ])
    const state = await unitOfDb(harness.db, 'u')
    expect(state).toMatchObject({
      rowState: 'projected',
      type: 'workflow',
      capability: 'wf-1',
      status: 'succeeded',
      calls: 1,
      tokInput: 40,
      costNano: 400,
      lastProjectedAt: T0 + 2,
      fingerprint: 'fp-1',
      claimedBy: null,
      claimedUntil: null,
      failures: 0,
      failureState: null,
    })
    expect(waiting(state)).toBe(false)
    expect(await factKeysOfDb(harness.db, 'u')).toEqual(
      projected.facts.map((row) => `${row.kind}/${row.rowKey}`).sort(),
    )
    const wrapper = (await factsOfDb(harness.db, 'u')).find((row) => row.rowKey === 'w-two')
    expect(wrapper).toMatchObject({ kind: 'wrapper', nRounds: 3, kStage: 'loop-two' })
    expect(await viewersOfDb(harness.db, 'u')).toEqual(['alice:owner', 'carol:collaborator'])
  })

  test('the same projection again writes no fact row; a changed row is rewritten alone', async () => {
    const store = createProjectionStore(harness.db)
    await project(harness, projectedUnit(), T0)

    await store.mark([mark('u', 'transition')], T0 + 10)
    const same = await claimOne(harness, 'u', T0 + 11)
    const unchanged = await recorded(harness, () =>
      store.write([projectedOutcome(same, projectedUnit(), { snapshotAt: T0 + 12 })], T0 + 13),
    )
    expect(writesOf(unchanged.recording, FACT_WRITE).map((statement) => statement.sql)).toEqual([])
    expect(writesOf(unchanged.recording, VIEWER_WRITE).map((statement) => statement.sql)).toEqual(
      [],
    )

    await store.mark([mark('u', 'transition')], T0 + 20)
    const next = await claimOne(harness, 'u', T0 + 21)
    const changed = await recorded(harness, () =>
      store.write(
        [projectedOutcome(next, projectedUnit({ secondRounds: 7 }), { snapshotAt: T0 + 22 })],
        T0 + 23,
      ),
    )
    const written = writesOf(changed.recording, FACT_WRITE).flatMap((statement) => [
      ...statement.values,
    ])
    expect(written).toContain('w-two')
    expect(written).not.toContain('w-one')
    const rows = await factsOfDb(harness.db, 'u')
    expect(rows.find((row) => row.rowKey === 'w-two')?.nRounds).toBe(7)
    expect(rows.find((row) => row.rowKey === 'w-one')?.nRounds).toBe(2)
  })

  test('a viewer added or gone is written alone', async () => {
    const store = createProjectionStore(harness.db)
    await project(harness, projectedUnit(), T0)
    await store.mark([mark('u', 'transition')], T0 + 10)
    const claimed = await claimOne(harness, 'u', T0 + 11)
    await store.write(
      [
        projectedOutcome(
          claimed,
          projectedOf(unitFacts(), {
            viewers: [
              { userId: 'alice', role: 'owner' },
              { userId: 'dave', role: 'observer' },
            ],
          }),
        ),
      ],
      T0 + 12,
    )
    expect(await viewersOfDb(harness.db, 'u')).toEqual(['alice:owner', 'dave:observer'])
  })

  test('a mark that lands while the unit is projected keeps it waiting; the next projection clears it', async () => {
    const store = createProjectionStore(harness.db)
    await store.mark([mark('u', 'transition')], T0)
    const first = await claimOne(harness, 'u', T0 + 100)
    expect(first.claimedSeq).toBe(1)
    // A change lands after the claim, before the write.
    await store.mark([mark('u', 'live')], T0 + 200)
    await store.write(
      [projectedOutcome(first, projectedUnit(), { snapshotAt: T0 + 150 })],
      T0 + 300,
    )
    const kept = await unitOfDb(harness.db, 'u')
    expect(kept).toMatchObject({
      dirtySeq: 2,
      projectedSeq: 1,
      dirtyReason: 'transition',
      claimedBy: null,
      claimedUntil: null,
    })
    expect(waiting(kept)).toBe(true)
    expect(kept.dirtyFirstAt).not.toBeNull()

    const second = await claimOne(harness, 'u', T0 + 400)
    expect(second.claimedSeq).toBe(2)
    await store.write(
      [projectedOutcome(second, projectedUnit(), { snapshotAt: T0 + 450 })],
      T0 + 500,
    )
    const clean = await unitOfDb(harness.db, 'u')
    expect({
      projectedSeq: clean.projectedSeq,
      dirtyFirstAt: clean.dirtyFirstAt,
      dirtyReason: clean.dirtyReason,
    }).toEqual({ projectedSeq: 2, dirtyFirstAt: null, dirtyReason: null })
  })

  // Design §4 step 4: "不等时，把 dirty_first_at 改为认领时刻" — the change that is still waiting
  // landed after the claim, so the lag it reports starts at the claim, not at the end of the write.
  test('what still waits after a moved sequence is dated from the moment of the claim', async () => {
    const store = createProjectionStore(harness.db)
    await store.mark([mark('u', 'transition')], T0)
    const claimed = await claimOne(harness, 'u', T0 + 1_000)
    await store.mark([mark('u', 'live')], T0 + 2_000)
    await store.write(
      [projectedOutcome(claimed, projectedUnit(), { snapshotAt: T0 + 1_500 })],
      T0 + 9_000,
    )
    expect((await unitOfDb(harness.db, 'u')).dirtyFirstAt).toBe(T0 + 1_000)
  })

  test('final_at: only an ended unit whose sequence still matched; kept by later finals; a reopening clears it', async () => {
    const store = createProjectionStore(harness.db)
    const ended = projectedUnit()
    await project(harness, ended, T0, { final: true })
    expect((await unitOfDb(harness.db, 'u')).finalAt).toBe(T0 + 3)

    await project(harness, ended, T0 + 100, { final: true })
    expect((await unitOfDb(harness.db, 'u')).finalAt).toBe(T0 + 3)

    // The sequence moved during the projection: not final.
    await store.mark([mark('u', 'transition')], T0 + 200)
    const moved = await claimOne(harness, 'u', T0 + 201)
    await store.mark([mark('u', 'transition')], T0 + 202)
    await store.write(
      [projectedOutcome(moved, ended, { final: true, snapshotAt: T0 + 203 })],
      T0 + 204,
    )
    expect((await unitOfDb(harness.db, 'u')).finalAt).toBeNull()

    const matched = await claimOne(harness, 'u', T0 + 300)
    await store.write(
      [projectedOutcome(matched, ended, { final: true, snapshotAt: T0 + 301 })],
      T0 + 302,
    )
    expect((await unitOfDb(harness.db, 'u')).finalAt).toBe(T0 + 302)

    // Reopened (retry, resume): the unit has not ended any more.
    const reopened = projectedOf(
      factsOf({ unit: unitOf({ id: 'u', taskId: 'u', status: 'active', endedAt: null }) }),
    )
    await project(harness, reopened, T0 + 400, { final: false })
    expect((await unitOfDb(harness.db, 'u')).finalAt).toBeNull()
  })

  test('failures count up to the limit; then the unit is given up with its last rows; a new signal retries it', async () => {
    const store = createProjectionStore(harness.db)
    const projected = projectedUnit()
    await project(harness, projected, T0)
    const rowsBefore = await factKeysOfDb(harness.db, 'u')

    await store.mark([mark('u', 'transition')], T0 + 10)
    let at = T0 + 100
    let wait = 100
    for (let failures = 1; failures < PROJECTION_FAILURE_LIMIT; failures++) {
      const claimed = await claimOne(harness, 'u', (at += wait))
      expect(claimed.failures).toBe(failures - 1)
      const result = await store.write([{ kind: 'failed', claimed, error: 'assembly failed' }], at)
      expect(result.failed).toBe(1)
      const state = await unitOfDb(harness.db, 'u')
      // Takeover review A-F5: not at once again — the five tries were used up within a second,
      // before whatever made the unit fail could pass. It waits five seconds per failure so far.
      const backoff = PROJECTION_FAILURE_BACKOFF_MS * failures
      expect(state).toMatchObject({
        failures,
        failureState: null,
        claimedBy: null,
        claimedUntil: at + backoff,
      })
      expect(waiting(state)).toBe(true)
      expect(await store.claim(claimInput(at + backoff))).toEqual([])
      wait = backoff + 1
    }
    const last = await claimOne(harness, 'u', (at += wait))
    await store.write([{ kind: 'failed', claimed: last, error: 'assembly failed' }], at)
    const givenUp = await unitOfDb(harness.db, 'u')
    expect(givenUp).toMatchObject({
      failures: PROJECTION_FAILURE_LIMIT,
      failureState: 'failed',
      failedAt: at,
      rowState: 'projected',
      calls: 1,
      lastProjectedAt: T0 + 2,
    })
    expect(waiting(givenUp)).toBe(false)
    // Counted with its last rows; counted as given up.
    expect(await factKeysOfDb(harness.db, 'u')).toEqual(rowsBefore)
    expect((await store.backlog(at)).failedUnits).toBe(1)
    expect(await store.claim(claimInput(at + 1))).toEqual([])

    // Any new signal tries again; a success resets the count.
    await store.mark([mark('u', 'live')], at + 10_000)
    const retried = await claimOne(harness, 'u', at + 10_001)
    await store.write(
      [projectedOutcome(retried, projected, { snapshotAt: at + 10_002 })],
      at + 10_003,
    )
    expect(await unitOfDb(harness.db, 'u')).toMatchObject({
      failures: 0,
      failureState: null,
      failedAt: null,
    })
    expect((await store.backlog(at + 10_004)).failedUnits).toBe(0)
  })

  test('a skipped unit only has its mark cleared', async () => {
    const store = createProjectionStore(harness.db)
    await project(harness, projectedUnit(), T0)
    const rows = await factKeysOfDb(harness.db, 'u')
    await store.mark([mark('u', 'review')], T0 + 10_000)
    const claimed = await claimOne(harness, 'u', T0 + 10_001)
    await store.write([{ kind: 'skip', claimed }], T0 + 10_002)
    const state = await unitOfDb(harness.db, 'u')
    expect(waiting(state)).toBe(false)
    expect(state.lastProjectedAt).toBe(T0 + 2)
    expect(await factKeysOfDb(harness.db, 'u')).toEqual(rows)
  })

  test('an archive written after the claim wins: the projection leaves the archived rows as they were', async () => {
    const store = createProjectionStore(harness.db)
    await project(harness, projectedUnit(), T0)
    await store.mark([mark('u', 'transition')], T0 + 10)
    const claimed = await claimOne(harness, 'u', T0 + 11)
    await harness.session.transaction(async (tx) => {
      await store.markArchivedInTx(tx, ['u'], T0 + 12)
    })
    await store.write(
      [projectedOutcome(claimed, projectedUnit({ secondRounds: 9 }), { snapshotAt: T0 + 13 })],
      T0 + 14,
    )
    const state = await unitOfDb(harness.db, 'u')
    expect(state).toMatchObject({
      rowState: 'projected',
      archivedAt: T0 + 12,
      lastProjectedAt: T0 + 2,
    })
    expect(waiting(state)).toBe(false)
    expect((await factsOfDb(harness.db, 'u')).find((row) => row.rowKey === 'w-two')?.nRounds).toBe(
      3,
    )
  })

  test('a deletion written after the claim wins: a projection read before it cannot write the unit back', async () => {
    const store = createProjectionStore(harness.db)
    await project(harness, projectedUnit(), T0)
    await store.mark([mark('u', 'transition')], T0 + 10)
    const claimed = await claimOne(harness, 'u', T0 + 11)
    const outcome = projectedOutcome(claimed, projectedUnit({ secondRounds: 9 }), {
      snapshotAt: T0 + 12,
    })
    await harness.session.transaction(async (tx) => {
      await store.tombstoneInTx(tx, ['u'], T0 + 13)
    })
    await store.write([outcome], T0 + 14)
    const state = await unitOfDb(harness.db, 'u')
    expect(state).toMatchObject({ rowState: 'tombstone', deletedAt: T0 + 13 })
    expect(waiting(state)).toBe(false)
    expect(await factKeysOfDb(harness.db, 'u')).toEqual([])
    expect(await viewersOfDb(harness.db, 'u')).toEqual([])
  })

  // Design §4 step 4.1 / §7.2: the deletion writes its tombstone first and holds the row lock until
  // it commits; the projection's write takes the unit rows' locks first with
  // `… WHERE deleted_at IS NULL AND archived_at IS NULL RETURNING`, so under READ COMMITTED it
  // waits, then re-reads the row and finds the tombstone. SQLite's writers never interleave: the
  // same steps run one after the other, with the same outcome.
  test('a projection write that meets a deletion in progress waits for it, then leaves the unit deleted', async () => {
    const store = createProjectionStore(harness.db)
    await project(harness, projectedUnit(), T0)
    await store.mark([mark('u', 'transition')], T0 + 10)
    const claimed = await claimOne(harness, 'u', T0 + 11)
    const outcome = projectedOutcome(claimed, projectedUnit({ secondRounds: 9 }), {
      snapshotAt: T0 + 12,
    })

    if (harness.capabilities.isolation === 'read-committed') {
      let release: () => void = () => {}
      const gate = new Promise<void>((resolve) => {
        release = resolve
      })
      let entered: () => void = () => {}
      const tombstoned = new Promise<void>((resolve) => {
        entered = resolve
      })
      const deleting = harness.session.transaction(async (tx) => {
        await store.tombstoneInTx(tx, ['u'], T0 + 13)
        entered()
        await gate
      })
      void deleting.catch(() => entered())
      await tombstoned
      const recording = harness.recordStatements()
      openRecordings.push(recording)
      const progress: { state: 'pending' | 'done' | 'failed' } = { state: 'pending' }
      const writing = store.write([outcome], T0 + 14).then(
        (result) => {
          progress.state = 'done'
          return result
        },
        (error: unknown) => {
          progress.state = 'failed'
          throw error
        },
      )
      void writing.catch(() => {})
      try {
        const deadline = Date.now() + 20_000
        while (!recording.dispatched.some((statement) => UNIT_LOCK.test(statement.sql))) {
          if (progress.state !== 'pending')
            throw new Error('the write ended before it met the row lock')
          if (Date.now() > deadline) throw new Error('the write never reached the unit rows')
          await new Promise((resolve) => setTimeout(resolve, 2))
        }
        // Held by the deletion: the write cannot have finished.
        await new Promise((resolve) => setTimeout(resolve, 50))
        expect(progress.state).toBe('pending')
      } finally {
        release()
        recording.stop()
      }
      await deleting
      await writing
    } else {
      await harness.session.transaction(async (tx) => {
        await store.tombstoneInTx(tx, ['u'], T0 + 13)
      })
      await store.write([outcome], T0 + 14)
    }

    const state = await unitOfDb(harness.db, 'u')
    expect(state).toMatchObject({ rowState: 'tombstone', deletedAt: T0 + 13 })
    expect(waiting(state)).toBe(false)
    expect(await factKeysOfDb(harness.db, 'u')).toEqual([])
    expect(await viewersOfDb(harness.db, 'u')).toEqual([])
  }, 60_000)

  test('a task with no row any more: a tombstone outcome drops the unit’s rows and viewers', async () => {
    const store = createProjectionStore(harness.db)
    await project(harness, projectedUnit(), T0)
    await store.mark([mark('u', 'transition')], T0 + 10)
    const claimed = await claimOne(harness, 'u', T0 + 11)
    const result = await store.write([{ kind: 'tombstone', claimed }], T0 + 12)
    expect(result.written).toBe(1)
    // Its numbers left the scopes they were in.
    expect([...result.changedScopes].sort()).toEqual([
      'all',
      'capability:workflow:wf-1',
      'type:workflow',
    ])
    const state = await unitOfDb(harness.db, 'u')
    expect(state).toMatchObject({ rowState: 'tombstone', deletedAt: T0 + 12 })
    expect(waiting(state)).toBe(false)
    expect(await factKeysOfDb(harness.db, 'u')).toEqual([])
    expect(await viewersOfDb(harness.db, 'u')).toEqual([])
  })

  test('a task of no unit: the marker carries its owner, times and viewers, and no rows', async () => {
    const store = createProjectionStore(harness.db)
    // It had been projected as a unit before (its kind retired since): those rows go.
    await project(harness, projectedUnit({ id: 'host' }), T0)
    await store.mark([mark('host', 'transition')], T0 + 10)
    const claimed = await claimOne(harness, 'host', T0 + 11)
    await store.write(
      [
        {
          kind: 'non-unit',
          claimed,
          row: nonUnitRow({
            taskId: 'host',
            ownerUserId: 'dave',
            startedAt: T0 - 50,
            terminalAt: T0 - 5,
          }),
          viewers: [{ unitId: 'host', userId: 'dave', role: 'owner' }],
        },
      ],
      T0 + 12,
    )
    const state = await unitOfDb(harness.db, 'host')
    expect(state).toMatchObject({
      rowState: 'non-unit',
      type: null,
      capability: null,
      status: null,
      ownerUserId: 'dave',
      startedAt: T0 - 50,
      terminalAt: T0 - 5,
      calls: 0,
      lastProjectedAt: T0 + 12,
      finalAt: null,
    })
    expect(waiting(state)).toBe(false)
    expect(await factKeysOfDb(harness.db, 'host')).toEqual([])
    expect(await viewersOfDb(harness.db, 'host')).toEqual(['dave:owner'])
  })
})

describeEachProvider('RFC-633 projection store — design §2.2 #7, the two views', (harness) => {
  const workgroup = (foldedRound: number) => {
    const facts = factsOf({
      unit: unitOf({
        id: 'wg',
        taskId: 'wg',
        type: 'workgroup',
        subjectId: 'wg-1',
        subjectName: 'Team',
      }),
      executions: [execOf({ stageKey: 'leader' })],
    })
    return projectedOf(facts, {
      kindFacts: [
        { kind: 'wg-member', rowKey: 'alice', values: { kMember: 'alice', nValue: 1 } },
        { kind: 'wg-round', rowKey: '1', values: { kRound: 1, nValue: 5 } },
      ],
      folded: {
        facts,
        numbers: unitNumbers(facts, T0),
        callPlaces: [],
        kindFacts: [
          {
            kind: 'wg-member',
            rowKey: 'member-human',
            values: { kMember: 'member-human', nValue: 1 },
          },
          { kind: 'wg-round', rowKey: '1', values: { kRound: 1, nValue: foldedRound } },
        ],
      },
    })
  }

  test('the rows of the two views are stored side by side and diffed by identity and variant', async () => {
    const store = createProjectionStore(harness.db)
    await project(harness, workgroup(4), T0)
    expect(
      (await factKeysOfDb(harness.db, 'wg')).filter((key) => !key.startsWith('execution/')),
    ).toEqual([
      'wg-member/alice@raw',
      'wg-member/member-human@folded',
      'wg-round/1@folded',
      'wg-round/1@raw',
    ])
    expect(
      (await factKeysOfDb(harness.db, 'wg')).filter((key) => key.startsWith('execution/')),
    ).toHaveLength(1)

    await store.mark([mark('wg', 'transition')], T0 + 10)
    const same = await claimOne(harness, 'wg', T0 + 11)
    const unchanged = await recorded(harness, () =>
      store.write([projectedOutcome(same, workgroup(4))], T0 + 12),
    )
    expect(writesOf(unchanged.recording, FACT_WRITE)).toEqual([])

    // Only the folded twin of the round changed: the raw one stays as it is.
    await store.mark([mark('wg', 'transition')], T0 + 20)
    const next = await claimOne(harness, 'wg', T0 + 21)
    await store.write([projectedOutcome(next, workgroup(6))], T0 + 22)
    const rounds = (await factsOfDb(harness.db, 'wg')).filter((row) => row.kind === 'wg-round')
    expect(rounds.map((row) => [row.kVariant, row.nValue])).toEqual([
      ['folded', 6],
      ['raw', 5],
    ])
  })
})

describeEachProvider('RFC-633 projection store — design §7.3, a case’s host tasks', (harness) => {
  /** A case whose call rows say which host task they came from. */
  function caseProjection(
    slices: readonly { readonly host: string; readonly calls: number }[],
    hosts: readonly string[],
  ) {
    const facts = factsOf({
      unit: unitOf({ id: 'case-1', taskId: null, type: 'digital-employee', subjectId: 'emp-1' }),
      usage: slices.map((slice) =>
        callOf({
          stageKey: `item-${slice.host}`,
          calls: slice.calls,
          endedCalls: slice.calls,
          tokenClasses: tokens(slice.calls * 10),
          withoutRun: { taskId: slice.host, purpose: 'task', systemKind: null },
        }),
      ),
      usageTaskIds: hosts,
    })
    const projected = projectedOf(facts, { hostTaskIds: hosts })
    const sourced = projected.facts.map(
      (row): ProjectedFactRow =>
        row.kind === 'call-slice'
          ? {
              ...row,
              kSourceTask: (row.jExtra as { withoutRun: { taskId: string } }).withoutRun.taskId,
            }
          : row,
    )
    return { ...projected, facts: sourced }
  }

  const sliceOf = async (host: string) =>
    (await factsOfDb(harness.db, 'case-1')).find(
      (row) => row.kind === 'call-slice' && row.kSourceTask === host,
    )
  const hostState = async (host: string) =>
    (await factsOfDb(harness.db, 'case-1')).find(
      (row) => row.kind === 'host-ref' && row.rowKey === host,
    )?.kStatus

  test('the rows of an archived host are kept as they are; the others are replaced', async () => {
    const store = createProjectionStore(harness.db)
    await project(
      harness,
      caseProjection(
        [
          { host: 'host-a', calls: 2 },
          { host: 'host-b', calls: 3 },
        ],
        ['host-a', 'host-b'],
      ),
      T0,
    )
    await harness.session.transaction(async (tx) => {
      await store.markArchivedInTx(tx, ['host-a'], T0 + 10)
    })
    expect(await hostState('host-a')).toBe('archived')
    expect((await unitOfDb(harness.db, 'case-1')).hasArchivedHosts).toBe(true)

    await store.mark([mark('case-1', 'transition', 'case')], T0 + 20)
    const claimed = await claimOne(harness, 'case-1', T0 + 21)
    expect(claimed.hasArchivedHosts).toBe(true)
    // The host's facts are gone with its task rows; the assembler may still list it as a host.
    await store.write(
      [
        projectedOutcome(
          claimed,
          caseProjection([{ host: 'host-b', calls: 4 }], ['host-a', 'host-b']),
          {
            keep: ['host-a'],
          },
        ),
      ],
      T0 + 22,
    )
    expect((await sliceOf('host-a'))?.nCalls).toBe(2)
    expect((await sliceOf('host-b'))?.nCalls).toBe(4)
    expect(await hostState('host-a')).toBe('archived')
    expect(await hostState('host-b')).toBe('present')
    expect((await unitOfDb(harness.db, 'case-1')).hasArchivedHosts).toBe(true)
  })

  test('a deleted host keeps its state through a re-projection', async () => {
    const store = createProjectionStore(harness.db)
    await project(
      harness,
      caseProjection(
        [
          { host: 'host-a', calls: 2 },
          { host: 'host-b', calls: 3 },
        ],
        ['host-a', 'host-b'],
      ),
      T0,
    )
    await harness.session.transaction(async (tx) => {
      await store.tombstoneInTx(tx, ['host-b'], T0 + 10)
    })
    expect(await hostState('host-b')).toBe('deleted')
    expect(await sliceOf('host-b')).toBeUndefined()
    const state = await unitOfDb(harness.db, 'case-1')
    expect(waiting(state)).toBe(true)

    const claimed = await claimOne(harness, 'case-1', T0 + 20)
    await store.write(
      [
        projectedOutcome(
          claimed,
          caseProjection([{ host: 'host-a', calls: 5 }], ['host-a', 'host-b']),
        ),
      ],
      T0 + 21,
    )
    expect(await hostState('host-b')).toBe('deleted')
    expect((await sliceOf('host-a'))?.nCalls).toBe(5)
  })

  test('concurrent batches sharing observation_definitions in opposite order do not deadlock', async () => {
    const store = createProjectionStore(harness.db)
    const ids = ['conc-a1', 'conc-a2', 'conc-b1', 'conc-b2']
    await store.mark(
      ids.map((id) => mark(id, 'backfill')),
      T0,
    )
    const batchA = await store.claim({
      ...claimInput(T0 + 1),
      owner: 'worker-a',
      live: 0,
      background: 2,
    })
    const batchB = await store.claim({
      ...claimInput(T0 + 1),
      owner: 'worker-b',
      live: 0,
      background: 2,
    })
    expect(batchA).toHaveLength(2)
    expect(batchB).toHaveLength(2)
    const def = (subjectId: string, revision: number) => ({
      subjectKind: 'workflow' as const,
      subjectId,
      revision,
      catalog: { subjectId, revision },
    })
    const make = (claimed: ClaimedUnit, defs: ReturnType<typeof def>[]) => {
      const base = projectedUnit({ id: claimed.unitId })
      return projectedOutcome(claimed, { ...base, definitions: defs }, { snapshotAt: T0 + 2 })
    }
    const defsForward = [def('wf-0', 0), def('wf-1', 0), def('wf-2', 0), def('wf-3', 0)]
    const defsReverse = [...defsForward].reverse()
    const [resA, resB] = await Promise.all([
      store.write([make(batchA[0]!, defsForward), make(batchA[1]!, defsForward)], T0 + 3),
      store.write([make(batchB[0]!, defsReverse), make(batchB[1]!, defsReverse)], T0 + 3),
    ])
    expect(resA.written).toBe(2)
    expect(resB.written).toBe(2)
    const saved = await store.definitions(
      defsForward.map(({ subjectKind, subjectId, revision }) => ({
        subjectKind,
        subjectId,
        revision,
      })),
    )
    expect(saved).toHaveLength(4)
  })

  test('RFC-633 P1-1/P1-6/P1-7/P2-2: concurrent host archive race, unit_status sync, retryFailed, tombstone failure clear, and hasPendingLiveMarks', async () => {
    const store = createProjectionStore(harness.db)
    // 1. Concurrent host archive between claim() and write() keeps facts and keeps unit dirty.
    await project(
      harness,
      caseProjection(
        [
          { host: 'host-a', calls: 2 },
          { host: 'host-b', calls: 3 },
        ],
        ['host-a', 'host-b'],
      ),
      T0,
    )
    await store.mark([mark('case-1', 'transition', 'case')], T0 + 10)
    const claimedBeforeArchive = await claimOne(harness, 'case-1', T0 + 11)
    expect(claimedBeforeArchive.hasArchivedHosts).toBe(false)
    // Host-a gets archived AFTER claimBeforeArchive!
    await harness.session.transaction(async (tx) => {
      await store.markArchivedInTx(tx, ['host-a'], T0 + 12)
    })
    // Stale write with empty keepSourceTasks must NOT drop host-a facts or reset hasArchivedHosts.
    await store.write(
      [
        projectedOutcome(
          claimedBeforeArchive,
          caseProjection([{ host: 'host-b', calls: 4 }], ['host-a', 'host-b']),
        ),
      ],
      T0 + 13,
    )
    expect((await sliceOf('host-a'))?.nCalls).toBe(2)
    const afterRace = await unitOfDb(harness.db, 'case-1')
    expect(afterRace.hasArchivedHosts).toBe(true)
    expect(waiting(afterRace)).toBe(true)

    // Subsequent re-projection sees `hasArchivedHosts: true` and syncs `unit_status` on kept rows.
    const reclaimed = await claimOne(harness, 'case-1', T0 + 20)
    expect(reclaimed.hasArchivedHosts).toBe(true)
    const activeBase = caseProjection([{ host: 'host-b', calls: 4 }], ['host-a', 'host-b'])
    const succeededProjected = {
      ...activeBase,
      unit: { ...activeBase.unit, status: 'failed' as const },
      facts: activeBase.facts.map((f) => ({ ...f, unitStatus: 'failed' as const })),
    }
    await store.write(
      [projectedOutcome(reclaimed, succeededProjected, { keep: ['host-a'] })],
      T0 + 21,
    )
    expect((await sliceOf('host-a'))?.unitStatus).toBe('failed')

    // 2. Failed unit daily retry (`retryFailed`) + tombstone clears failed state from backlog.
    await store.mark([mark('fail-u', 'live'), mark('del-fail-u', 'live')], T0 + 30)
    // A minute apart: a unit that failed is not claimed again before its back-off is over.
    let failedAt = T0 + 31
    for (let i = 0; i < PROJECTION_FAILURE_LIMIT; i += 1) {
      failedAt = T0 + 31 + i * 60_000
      const c = await store.claim({ ...claimInput(failedAt), throttleMs: 0 })
      expect(c.map((claimed) => claimed.unitId).sort()).toEqual(['del-fail-u', 'fail-u'])
      await store.write(
        c.map((claimed) => ({ kind: 'failed' as const, claimed, error: 'boom' })),
        failedAt,
      )
    }
    expect((await store.backlog(failedAt + 100)).failedUnits).toBe(2)
    // Tombstone one failed unit → backlog drops to 1 immediately.
    await harness.session.transaction(async (tx) => {
      await store.tombstoneInTx(tx, ['del-fail-u'], failedAt + 101)
    })
    expect((await store.backlog(failedAt + 102)).failedUnits).toBe(1)
    // Before 24h cutoff, retryFailed does nothing; after cutoff, it re-marks `fail-u` dirty.
    expect(await store.retryFailed({ cutoff: T0, now: failedAt + 105, limit: 100 })).toBe(0)
    expect(
      await store.retryFailed({
        cutoff: failedAt,
        now: failedAt + 86_400_000,
        limit: 100,
      }),
    ).toBe(1)
    expect((await store.backlog(failedAt + 86_400_000)).failedUnits).toBe(0)
    expect(await store.hasPendingLiveMarks()).toBe(true)
  })
})

// Takeover review (2026-12-02), A-F3 / A-F2 / A-F1 — found in the first implementation:
//   - a write did not check whether its read was still the newest: a slice whose lease had run out
//     (a long assembly, a stalled connection) wrote over the newer projection of whoever had
//     claimed the unit since, and could leave a row waiting with no reason — never claimed again;
//   - a slice that failed as a whole had no way to hand its units back;
//   - "every unfinished unit projected" could not tell the marks of the start from later ones.
// The implementation gate of the same day added: the check must not be "is the claim still
// mine" — a unit that takes longer than a lease to project would be claimed back and forth by
// PostgreSQL's two workers and never written. It is "was the unit projected since I claimed it".
describeEachProvider('RFC-633 projection store — one writer per unit at a time', (harness) => {
  const numbersOf = async (unitId: string) => {
    const unit = await unitOfDb(harness.db, unitId)
    return { tokInput: unit.tokInput, projectedSeq: unit.projectedSeq, waiting: waiting(unit) }
  }
  const projectionWith = (input: number) =>
    projectedOf(
      factsOf({
        unit: unitOf({ id: 'u', taskId: 'u' }),
        usage: [callOf({ tokenClasses: tokens(input), costNano: input })],
      }),
      { viewers: VIEWERS },
    )
  const LEASE = 60_000

  test('a claim taken again after its lease ran out: the late write of the first holder writes nothing', async () => {
    const store = createProjectionStore(harness.db)
    await store.mark([mark('u', 'transition')], T0)
    const first = await claimOne(harness, 'u', T0 + 1)
    expect(first.claimedAt).toBe(T0 + 1)
    // The lease runs out while the first slice is still reading; another slice takes the unit
    // and writes what it read later.
    const second = await claimOne(harness, 'u', T0 + 2 + LEASE)
    await store.write(
      [projectedOutcome(second, projectionWith(200), { snapshotAt: T0 + 3 + LEASE })],
      T0 + 4 + LEASE,
    )
    expect(await numbersOf('u')).toEqual({ tokInput: 200, projectedSeq: 1, waiting: false })

    // The first slice finishes at last: the unit was projected since it claimed it.
    const late = await store.write(
      [projectedOutcome(first, projectionWith(100), { snapshotAt: T0 + 2 })],
      T0 + 5 + LEASE,
    )
    expect({ written: late.written, failed: late.failed }).toEqual({ written: 0, failed: 0 })
    expect([...late.changedScopes]).toEqual([])
    const after = await unitOfDb(harness.db, 'u')
    expect(after).toMatchObject({ tokInput: 200, projectedSeq: 1, lastProjectedAt: T0 + 3 + LEASE })
    expect(waiting(after)).toBe(false)
    // Nor does its failure count against the unit.
    await store.write([{ kind: 'failed', claimed: first, error: 'too late' }], T0 + 6 + LEASE)
    expect((await unitOfDb(harness.db, 'u')).failures).toBe(0)
  })

  test('a slice that is only late still writes; whoever read later then writes over it', async () => {
    const store = createProjectionStore(harness.db)
    await store.mark([mark('u', 'transition')], T0)
    const first = await claimOne(harness, 'u', T0 + 1)
    // The unit takes longer than its lease: it is claimed again while the first slice works.
    const second = await claimOne(harness, 'u', T0 + 2 + LEASE)
    // Nobody has written since the first claim: what the first slice read is the newest there is.
    const late = await store.write(
      [projectedOutcome(first, projectionWith(100), { snapshotAt: T0 + 2 })],
      T0 + 3 + LEASE,
    )
    expect(late.written).toBe(1)
    expect(await numbersOf('u')).toEqual({ tokInput: 100, projectedSeq: 1, waiting: false })
    // The second slice read later: its write replaces the first.
    await store.write(
      [projectedOutcome(second, projectionWith(200), { snapshotAt: T0 + 5 + LEASE })],
      T0 + 6 + LEASE,
    )
    expect(await numbersOf('u')).toEqual({ tokInput: 200, projectedSeq: 1, waiting: false })
    // Written the other way round the older read would be dropped (the test above): either way
    // the unit ends with the newest read, and is never left unwritten.
  })

  test('a claim handed back is nobody’s: the unit is claimed again at once, by whoever comes', async () => {
    const store = createProjectionStore(harness.db)
    await store.mark([mark('u', 'transition'), mark('v', 'transition')], T0)
    const claimed = await store.claim(claimInput(T0 + 1))
    expect(claimed.map((unit) => unit.unitId).sort()).toEqual(['u', 'v'])
    // Another instance's claims are not this one's to hand back.
    await store.unclaim(['u', 'v'], 'another-instance')
    expect(await store.claim(claimInput(T0 + 2))).toEqual([])
    await store.unclaim(['u'], 'slice')
    expect(await unitOfDb(harness.db, 'u')).toMatchObject({ claimedBy: null, claimedUntil: null })
    expect((await unitOfDb(harness.db, 'v')).claimedBy).toBe('slice')
    await store.unclaim([], 'slice')
    // Within the lease it had: only a released claim lets the unit be taken.
    const again = await store.claim(claimInput(T0 + 4))
    expect(again.map((unit) => unit.unitId)).toEqual(['u'])
    // It still waits as it did: handing back changes nothing else.
    expect(await unitOfDb(harness.db, 'u')).toMatchObject({
      rowState: 'placeholder',
      dirtyReason: 'transition',
      failures: 0,
    })
  })

  test('a claim that does not say when it was taken (a caller that builds its own) is written as before', async () => {
    const store = createProjectionStore(harness.db)
    await store.mark([mark('u', 'transition')], T0)
    const first = await claimOne(harness, 'u', T0 + 1)
    const second = await claimOne(harness, 'u', T0 + 2 + LEASE)
    await store.write(
      [projectedOutcome(second, projectionWith(200), { snapshotAt: T0 + 3 + LEASE })],
      T0 + 4 + LEASE,
    )
    const { claimedAt: _at, ...anonymous } = first
    await store.write(
      [projectedOutcome(anonymous, projectionWith(100), { snapshotAt: T0 + 2 })],
      T0 + 5 + LEASE,
    )
    expect((await numbersOf('u')).tokInput).toBe(100)
  })

  test('the marks of the live part that were waiting by a moment, apart from those that came later', async () => {
    const store = createProjectionStore(harness.db)
    expect(await store.hasPendingLiveMarks()).toBe(false)
    expect(await store.hasPendingLiveMarks(T0)).toBe(false)
    // The background's marks are never part of it.
    await store.mark([mark('old-history', 'backfill'), mark('to-archive', 'archive')], T0 - 10)
    expect(await store.hasPendingLiveMarks()).toBe(false)

    await store.mark([mark('later', 'live')], T0 + 1_000)
    expect(await store.hasPendingLiveMarks()).toBe(true)
    expect(await store.hasPendingLiveMarks(T0)).toBe(false)
    expect(await store.hasPendingLiveMarks(T0 + 1_000)).toBe(true)

    for (const reason of ['transition', 'sweep', 'review'] as const) {
      await store.mark([mark(`at-start-${reason}`, reason)], T0 - 5)
      expect(await store.hasPendingLiveMarks(T0)).toBe(true)
      const claimed = (await store.claim({ ...claimInput(T0 + 2_000), throttleMs: 0 })).filter(
        (unit) => unit.unitId === `at-start-${reason}`,
      )
      await store.write(
        claimed.map((unit) => ({ kind: 'skip' as const, claimed: unit })),
        T0 + 2_001,
      )
      expect(await store.hasPendingLiveMarks(T0)).toBe(false)
    }
    // A unit marked again while it waits keeps the moment it first waited from.
    await store.mark([mark('later', 'transition')], T0 + 5_000)
    expect(await store.hasPendingLiveMarks(T0 + 1_000)).toBe(true)
    expect(await store.hasPendingLiveMarks(T0 + 999)).toBe(false)
  })

  test('RFC-700 T3b: mixed batch write preserves placeholder fast-path, live CAS/finalAt upsert, tombstone scope invalidation, and duplicate-fact rejection', async () => {
    const store = createProjectionStore(harness.db)
    // Seed existing live units (finalized at T0 + 3) and a unit to tombstone.
    await project(harness, projectedUnit({ id: 'u-live' }), T0, { final: true })
    await project(harness, projectedUnit({ id: 'u-kept-final' }), T0, { final: true })
    await project(harness, projectedUnit({ id: 'u-gone' }), T0, { final: true })
    expect((await unitOfDb(harness.db, 'u-live'))?.finalAt).toBe(T0 + 3)
    expect((await unitOfDb(harness.db, 'u-kept-final'))?.finalAt).toBe(T0 + 3)

    // Mark a brand-new placeholder, re-mark u-live & u-kept-final, and mark u-gone for tombstone.
    await store.mark(
      [
        mark('u-new', 'transition'),
        mark('u-live', 'live'),
        mark('u-kept-final', 'transition'),
        mark('u-gone', 'transition'),
      ],
      T0 + 20,
    )
    const claimed = await store.claim({ ...claimInput(T0 + 21), throttleMs: 0 })
    const byId = new Map(claimed.map((entry) => [entry.unitId, entry]))
    expect(byId.has('u-new')).toBe(true)
    expect(byId.has('u-live')).toBe(true)
    expect(byId.has('u-kept-final')).toBe(true)
    expect(byId.has('u-gone')).toBe(true)

    // Concurrent higher-priority mark lands on u-live AFTER claim so dirtySeq > claimedSeq
    // and dirtyReason escalates from 'live' to 'transition'.
    await store.mark([mark('u-live', 'transition')], T0 + 25)
    const afterConcurrentMark = await unitOfDb(harness.db, 'u-live')
    const expectedDirtySeq = afterConcurrentMark!.dirtySeq

    const result = await store.write(
      [
        projectedOutcome(byId.get('u-new')!, projectedUnit({ id: 'u-new' }), {
          snapshotAt: T0 + 30,
          final: true,
        }),
        projectedOutcome(byId.get('u-live')!, projectedUnit({ id: 'u-live', secondRounds: 5 }), {
          snapshotAt: T0 + 30,
          final: true,
        }),
        projectedOutcome(
          byId.get('u-kept-final')!,
          projectedUnit({ id: 'u-kept-final', secondRounds: 4 }),
          {
            snapshotAt: T0 + 30,
            final: true,
          },
        ),
        { kind: 'tombstone', claimed: byId.get('u-gone')! },
      ],
      T0 + 31,
    )

    expect(result.written).toBe(4)
    expect(result.changedScopes.has('all')).toBe(true)

    // Brand-new placeholder became finalized projected row with all facts & viewers.
    const newRow = await unitOfDb(harness.db, 'u-new')
    expect(newRow).toMatchObject({
      rowState: 'projected',
      finalAt: T0 + 31,
      dirtyFirstAt: null,
      dirtyReason: null,
    })
    expect((await factsOfDb(harness.db, 'u-new')).length).toBeGreaterThan(0)
    expect((await viewersOfDb(harness.db, 'u-new')).length).toBe(VIEWERS.length)

    // Re-projected unit with a concurrent mark preserves dirtySeq + escalated dirtyReason +
    // claimedAt as dirtyFirstAt, and clears finalAt because dirtySeq > claimedSeq.
    const liveRow = await unitOfDb(harness.db, 'u-live')
    expect(liveRow).toMatchObject({
      rowState: 'projected',
      dirtySeq: expectedDirtySeq,
      projectedSeq: byId.get('u-live')!.claimedSeq,
      dirtyFirstAt: T0 + 21,
      dirtyReason: 'transition',
      finalAt: null,
    })

    // Re-projected unit whose dirtySeq === claimedSeq preserves its earlier finalAt via COALESCE.
    const keptFinalRow = await unitOfDb(harness.db, 'u-kept-final')
    expect(keptFinalRow).toMatchObject({
      rowState: 'projected',
      dirtyFirstAt: null,
      dirtyReason: null,
      finalAt: T0 + 3,
    })

    // Tombstone dropped its rows & viewers.
    const goneRow = await unitOfDb(harness.db, 'u-gone')
    expect(goneRow).toMatchObject({ rowState: 'tombstone', deletedAt: T0 + 31 })
    expect(await factKeysOfDb(harness.db, 'u-gone')).toEqual([])
    expect(await viewersOfDb(harness.db, 'u-gone')).toEqual([])

    // Duplicate factIdentity on a brand-new placeholder still throws (parity with diffFactRows).
    await store.mark([mark('u-dup', 'transition')], T0 + 40)
    const dupClaim = await claimOne(harness, 'u-dup', T0 + 41)
    const dupBase = projectedUnit({ id: 'u-dup' })
    const dupProjected: ProjectedUnit = {
      ...dupBase,
      facts: [dupBase.facts[0]!, dupBase.facts[0]!],
    }
    await expect(
      store.write([projectedOutcome(dupClaim, dupProjected, { snapshotAt: T0 + 42 })], T0 + 43),
    ).rejects.toThrow(/duplicate/i)
  })
})
