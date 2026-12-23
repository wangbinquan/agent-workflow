// RFC-633 §14 item 3 (design/RFC-633-observability-complete-live-statistics/design.md §5.1, §5.2,
// §4 step 1, §5.5, §8.10) — the marks and claims of the statistics projection's store, on both
// engines.
//
// Why this test exists: every signal of every write site ends in a mark, and the drain loop only
// ever sees what a claim hands it. A mark that resets its sequence loses an update; a first time
// that moves hides how late the statistics are; a reason that a background mark overwrites puts a
// state transition behind the history backfill; a claim that ignores its lease or the throttle
// projects one unit twice at once or a busy unit forever. This file locks:
//   - §5.1: `dirty_seq + 1`, `dirty_first_at` kept from the first mark, the reason of a waiting
//     row the more urgent one (transition > live > sweep > review > backfill = archive) and of a
//     clean row the new one; one batch moves a unit once; a mark in the caller's transaction is
//     part of it;
//   - §4 step 1 / §5.2: the claim order (live part by priority, oldest first, then the background
//     share, which is never zero and fills what the live part leaves), the lease, the 2-second
//     throttle (transition exempt), and that two slices claiming at once never share a unit
//     (PostgreSQL: `FOR UPDATE SKIP LOCKED`);
//   - §8.10: versions that move by one per bump, lose nothing to concurrent bumps and read the
//     same from every store; the key-value state;
//   - §5.5: the backlog — the lag is the oldest mark of the live part only.
import { expect, test } from 'bun:test'

import { createProjectionStore } from '@/modules/run-observability/infrastructure/projection/projectionStore'
import { describeEachProvider } from './helpers/eachProvider'
import {
  T0,
  mark,
  projectedOf,
  projectedOutcome,
  seedUnitRow,
  unitOfDb,
  unitState,
  waiting,
} from './helpers/rfc633ProjectionFixtures'
import { factsOf, unitOf } from './helpers/rfc630ProcessBuilders'

const LEASE_MS = 60_000
const THROTTLE_MS = 2_000

const claimInput = (
  now: number,
  over: { owner?: string; live?: number; background?: number } = {},
) => ({
  owner: over.owner ?? 'slice-one',
  now,
  leaseMs: LEASE_MS,
  throttleMs: THROTTLE_MS,
  live: over.live ?? 50,
  background: over.background ?? 50,
})

describeEachProvider('RFC-633 projection store — marks', (harness) => {
  test('a mark inserts a placeholder; each later mark moves the sequence by one and keeps the first time', async () => {
    const store = createProjectionStore(harness.db)
    await store.mark([mark('u', 'live')], T0)
    expect(await unitOfDb(harness.db, 'u')).toMatchObject({
      rowState: 'placeholder',
      unitKind: 'task',
      dirtySeq: 1,
      projectedSeq: 0,
      dirtyFirstAt: T0,
      dirtyReason: 'live',
    })
    await store.mark([mark('u', 'live')], T0 + 5_000)
    await store.mark([mark('u', 'live')], T0 + 9_000)
    expect(await unitOfDb(harness.db, 'u')).toMatchObject({
      dirtySeq: 3,
      projectedSeq: 0,
      dirtyFirstAt: T0,
    })
    await store.mark([mark('case-1', 'transition', 'case')], T0)
    expect(await unitOfDb(harness.db, 'case-1')).toMatchObject({
      rowState: 'placeholder',
      unitKind: 'case',
    })
  })

  test('a waiting unit keeps the more urgent reason; a projected unit takes the new one', async () => {
    const store = createProjectionStore(harness.db)
    const reasonAfter = async (reason: Parameters<typeof mark>[1], at: number) => {
      await store.mark([mark('u', reason)], at)
      return (await unitOfDb(harness.db, 'u')).dirtyReason
    }
    expect(await reasonAfter('backfill', T0)).toBe('backfill')
    expect(await reasonAfter('review', T0 + 1)).toBe('review')
    expect(await reasonAfter('backfill', T0 + 2)).toBe('review')
    expect(await reasonAfter('sweep', T0 + 3)).toBe('sweep')
    expect(await reasonAfter('live', T0 + 4)).toBe('live')
    expect(await reasonAfter('review', T0 + 5)).toBe('live')
    expect(await reasonAfter('transition', T0 + 6)).toBe('transition')
    expect(await reasonAfter('live', T0 + 7)).toBe('transition')

    // Projected with the sequence it was claimed at: clean, no reason, no first time.
    const [claimed] = await store.claim(claimInput(T0 + 10))
    expect(claimed).toBeDefined()
    await store.write([{ kind: 'skip', claimed: claimed! }], T0 + 11)
    const clean = await unitOfDb(harness.db, 'u')
    expect(waiting(clean)).toBe(false)
    expect({ reason: clean.dirtyReason, firstAt: clean.dirtyFirstAt }).toEqual({
      reason: null,
      firstAt: null,
    })
    // A clean row takes the new reason, however unurgent, and starts a new first time.
    expect(await reasonAfter('review', T0 + 20)).toBe('review')
    expect((await unitOfDb(harness.db, 'u')).dirtyFirstAt).toBe(T0 + 20)

    // Backfill and archive weigh the same: the reason already there stays.
    await store.mark([mark('v', 'backfill')], T0)
    await store.mark([mark('v', 'archive')], T0 + 1)
    expect((await unitOfDb(harness.db, 'v')).dirtyReason).toBe('backfill')
  })

  test('one batch moves each unit once, with its most urgent reason', async () => {
    const store = createProjectionStore(harness.db)
    await store.mark(
      [mark('u', 'review'), mark('u', 'transition'), mark('u', 'live'), mark('w', 'backfill')],
      T0,
    )
    expect(await unitOfDb(harness.db, 'u')).toMatchObject({
      dirtySeq: 1,
      dirtyReason: 'transition',
    })
    expect(await unitOfDb(harness.db, 'w')).toMatchObject({ dirtySeq: 1, dirtyReason: 'backfill' })
  })

  test('a mark in the caller’s transaction is part of it: a rollback leaves nothing behind', async () => {
    const store = createProjectionStore(harness.db)
    await expect(
      harness.session.transaction(async (tx) => {
        await store.mark([mark('rolled-back', 'transition')], T0, tx)
        throw new Error('the owner’s write failed')
      }),
    ).rejects.toThrow('the owner’s write failed')
    expect(await unitState(harness.db, 'rolled-back')).toBeNull()
    await harness.session.transaction(async (tx) => {
      await store.mark([mark('committed', 'transition')], T0, tx)
    })
    expect((await unitOfDb(harness.db, 'committed')).dirtySeq).toBe(1)
  })
})

describeEachProvider('RFC-633 projection store — claims', (harness) => {
  test('the live part goes first by priority, oldest first within a reason, then the background; a lease keeps a unit out of other claims until it ends', async () => {
    const store = createProjectionStore(harness.db)
    await store.mark([mark('a', 'transition')], T0 + 3)
    await store.mark([mark('a2', 'transition')], T0 + 1)
    await store.mark([mark('b', 'live')], T0 + 1)
    await store.mark([mark('c', 'sweep')], T0)
    await store.mark([mark('d', 'review')], T0)
    await store.mark([mark('e', 'backfill')], T0)
    await store.mark([mark('f', 'archive')], T0)

    const claimed = await store.claim(claimInput(T0 + 10))
    expect(claimed.slice(0, 5).map((unit) => [unit.unitId, unit.reason])).toEqual([
      ['a2', 'transition'],
      ['a', 'transition'],
      ['b', 'live'],
      ['c', 'sweep'],
      ['d', 'review'],
    ])
    expect(new Set(claimed.slice(5).map((unit) => unit.unitId))).toEqual(new Set(['e', 'f']))
    expect(claimed.every((unit) => unit.claimedSeq === 1)).toBe(true)
    expect(claimed[0]).toMatchObject({
      unitKind: 'task',
      rowState: 'placeholder',
      lastProjectedAt: null,
      archivedAt: null,
      deletedAt: null,
      hasArchivedHosts: false,
      failures: 0,
    })
    expect(await unitOfDb(harness.db, 'a')).toMatchObject({
      claimedBy: 'slice-one',
      claimedUntil: T0 + 10 + LEASE_MS,
    })

    // Under lease: no other slice takes them.
    expect(await store.claim(claimInput(T0 + 20, { owner: 'slice-two' }))).toEqual([])
    // The lease has run out and the marks still wait: they are taken again.
    const again = await store.claim(claimInput(T0 + 10 + LEASE_MS + 1, { owner: 'slice-two' }))
    expect(again.map((unit) => unit.unitId).sort()).toEqual(['a', 'a2', 'b', 'c', 'd', 'e', 'f'])
  })

  test('the claim records the sequence it saw', async () => {
    const store = createProjectionStore(harness.db)
    for (let index = 0; index < 4; index++) await store.mark([mark('u', 'live')], T0 + index)
    const [claimed] = await store.claim(claimInput(T0 + 10))
    expect(claimed?.claimedSeq).toBe(4)
  })

  test('the background share is taken however long the live backlog is', async () => {
    const store = createProjectionStore(harness.db)
    await store.mark(
      ['t1', 't2', 't3', 't4', 't5'].map((id) => mark(id, 'transition')),
      T0,
    )
    await store.mark(
      ['b1', 'b2', 'b3'].map((id) => mark(id, 'backfill')),
      T0,
    )
    const claimed = await store.claim(claimInput(T0 + 1, { live: 2, background: 1 }))
    expect(claimed.map((unit) => [unit.unitId, unit.reason])).toEqual([
      ['t1', 'transition'],
      ['t2', 'transition'],
      ['b1', 'backfill'],
    ])
  })

  test('the background share is the archive’s marks, then the backfill’s', async () => {
    const store = createProjectionStore(harness.db)
    await store.mark(
      ['t1', 't2', 't3'].map((id) => mark(id, 'transition')),
      T0,
    )
    await store.mark([mark('b1', 'backfill')], T0)
    await store.mark([mark('a1', 'archive')], T0 + 1)
    const claimed = await store.claim(claimInput(T0 + 2, { live: 2, background: 2 }))
    expect(claimed.map((unit) => [unit.unitId, unit.reason])).toEqual([
      ['t1', 'transition'],
      ['t2', 'transition'],
      ['a1', 'archive'],
      ['b1', 'backfill'],
    ])
  })

  test('the background fills what the live part leaves of a slice', async () => {
    const store = createProjectionStore(harness.db)
    await store.mark([mark('t1', 'transition')], T0)
    await store.mark(
      ['b1', 'b2', 'b3', 'b4', 'b5'].map((id) => mark(id, 'backfill')),
      T0,
    )
    const claimed = await store.claim(claimInput(T0 + 1, { live: 3, background: 1 }))
    expect(claimed.map((unit) => unit.unitId)).toEqual(['t1', 'b1', 'b2', 'b3'])
  })

  test('a unit projected less than 2 seconds ago waits for a live claim; a transition is taken at once', async () => {
    const store = createProjectionStore(harness.db)
    const projected = projectedOf(factsOf({ unit: unitOf({ id: 'u', taskId: 'u' }) }))
    await store.mark([mark('u', 'transition')], T0)
    const [first] = await store.claim(claimInput(T0 + 1))
    const snapshotAt = T0 + 2
    await store.write([projectedOutcome(first!, projected, { snapshotAt })], T0 + 3)
    expect((await unitOfDb(harness.db, 'u')).lastProjectedAt).toBe(snapshotAt)

    await store.mark([mark('u', 'live')], snapshotAt + 500)
    expect(await store.claim(claimInput(snapshotAt + 1_000))).toEqual([])
    expect(await store.claim(claimInput(snapshotAt + THROTTLE_MS - 1))).toEqual([])
    const [second] = await store.claim(claimInput(snapshotAt + THROTTLE_MS))
    expect(second?.unitId).toBe('u')
    const secondAt = snapshotAt + THROTTLE_MS + 1
    await store.write([projectedOutcome(second!, projected, { snapshotAt: secondAt })], secondAt)

    // A transition is not throttled.
    await store.mark([mark('u', 'transition')], secondAt + 100)
    const [third] = await store.claim(claimInput(secondAt + 200))
    expect(third?.unitId).toBe('u')
  })

  test('two slices claiming at once never take the same unit', async () => {
    const store = createProjectionStore(harness.db)
    const ids = Array.from({ length: 12 }, (_, index) => `unit-${String(index).padStart(2, '0')}`)
    await store.mark(
      ids.map((id) => mark(id, 'live')),
      T0,
    )
    const [one, two] = await Promise.all([
      store.claim(claimInput(T0 + 1, { owner: 'slice-one', live: 8, background: 1 })),
      store.claim(claimInput(T0 + 1, { owner: 'slice-two', live: 8, background: 1 })),
    ])
    const first = one.map((unit) => unit.unitId)
    const second = two.map((unit) => unit.unitId)
    expect(first.filter((id) => second.includes(id))).toEqual([])
    expect([...first, ...second].sort()).toEqual(ids)
    for (const id of first) expect((await unitOfDb(harness.db, id)).claimedBy).toBe('slice-one')
    for (const id of second) expect((await unitOfDb(harness.db, id)).claimedBy).toBe('slice-two')
  })
})

describeEachProvider('RFC-633 projection store — versions, state and backlog', (harness) => {
  test('each bump moves a scope by one; every store reads the same versions', async () => {
    const store = createProjectionStore(harness.db)
    expect(await store.versions()).toEqual(new Map())
    expect(
      Object.fromEntries(await store.bumpVersions(new Set(['all', 'type:workflow']), T0)),
    ).toEqual({
      all: 1,
      'type:workflow': 1,
    })
    expect(Object.fromEntries(await store.bumpVersions(new Set(['all']), T0 + 1))).toEqual({
      all: 2,
    })
    expect(await store.bumpVersions(new Set(), T0 + 2)).toEqual(new Map())
    const expected = { all: 2, 'type:workflow': 1 }
    expect(Object.fromEntries(await store.versions())).toEqual(expected)
    // Another instance reads the persisted versions (design §8.10, D9).
    expect(Object.fromEntries(await createProjectionStore(harness.db).versions())).toEqual(expected)
  })

  test('concurrent bumps lose nothing', async () => {
    const store = createProjectionStore(harness.db)
    await Promise.all(
      Array.from({ length: 6 }, (_, index) => store.bumpVersions(new Set(['all']), T0 + index)),
    )
    expect((await store.versions()).get('all')).toBe(6)
  })

  test('the state holds one value per key; a later write replaces it', async () => {
    const store = createProjectionStore(harness.db)
    expect(await store.state('drained-at')).toBeNull()
    await store.setState('drained-at', T0, T0)
    expect(await store.state<number>('drained-at')).toBe(T0)
    await store.setState('backfill', { coveredFrom: T0, taskDone: false }, T0)
    await store.setState('backfill', { coveredFrom: T0 - 1, taskDone: true }, T0 + 1)
    expect(await store.state('backfill')).toEqual({ coveredFrom: T0 - 1, taskDone: true })
    expect(await store.state<number>('drained-at')).toBe(T0)
  })

  test('the lag is the oldest mark of the live part; the background is counted apart', async () => {
    const store = createProjectionStore(harness.db)
    await store.mark([mark('backfilled', 'backfill')], T0 - 90_000)
    await store.mark([mark('archived', 'archive')], T0 - 80_000)
    await store.mark([mark('reviewed', 'review')], T0 - 70_000)
    await store.mark([mark('swept', 'sweep')], T0 - 60_000)
    expect((await store.backlog(T0)).lagMs).toBeNull()

    await store.mark([mark('heard', 'live')], T0 - 20_000)
    await store.mark([mark('ended', 'transition')], T0 - 10_000)
    const backlog = await store.backlog(T0)
    expect(backlog.lagMs).toBe(20_000)
    expect(Object.fromEntries(backlog.byReason)).toEqual({
      backfill: 1,
      archive: 1,
      review: 1,
      sweep: 1,
      live: 1,
      transition: 1,
    })
    expect(backlog.failedUnits).toBe(0)

    // A projected unit is not in the backlog; a unit given up is counted as such.
    await seedUnitRow(harness.db, { unitId: 'clean', dirtySeq: 3, projectedSeq: 3 })
    await seedUnitRow(harness.db, {
      unitId: 'given-up',
      dirtySeq: 5,
      projectedSeq: 5,
      failures: 5,
      failureState: 'failed',
    })
    const after = await store.backlog(T0)
    expect([...after.byReason.values()].reduce((total, count) => total + count, 0)).toBe(6)
    expect(after.failedUnits).toBe(1)
  })
})
