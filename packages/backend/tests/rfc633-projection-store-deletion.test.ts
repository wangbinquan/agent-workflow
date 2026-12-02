// RFC-633 §14 item 4 (design/RFC-633-observability-complete-live-statistics/design.md §7.2, §7.3,
// §5.1 "同时标记", §2.2 #15) — what the statistics projection's store does inside a task deletion
// and a task archive, the rows the archive readiness rule reads, and what holds a task, on both
// engines.
//
// Why this test exists: a deleted task's numbers must leave every unit that held them — its own
// rows, the `invoked` rows and inherited gate rounds of the tasks above it, the rows a case took
// from it as a host — inside the deletion transaction, with the units that lost something marked
// to be projected again (a case as a case). An archived task keeps counting, so the archive only
// stamps it, and a case that served it keeps that host's rows from then on. And the marks reach
// the units holding a task in one write (two hops in one, §5.1), and a running call's usage moves
// the versions of every scope that holds it (§2.2 #15). This file locks:
//   - `tombstoneInTx`: tombstone (inserted when there was no row, first time kept), the task's own
//     rows and viewers gone, other units' `invoked` / inherited `gate-round` rows gone, `host-ref`
//     turned deleted and the host's rows gone, the referencing units marked transition (cases as
//     cases), the scopes the deleted units were in; a rollback leaves all of it as it was;
//   - `markArchivedInTx`: `archived_at` once, host references archived (deleted stay deleted), the
//     case flagged as having archived hosts;
//   - `readiness`: current, failed, terminal and projection times, a host task read through its
//     case;
//   - `holders` and `scopesOfTasks`.
import { expect, test } from 'bun:test'

import { createProjectionStore } from '@/modules/run-observability/infrastructure/projection/projectionStore'
import { describeEachProvider } from './helpers/eachProvider'
import {
  T0,
  factKeysOfDb,
  factsOfDb,
  seedFactRow,
  seedUnitRow,
  seedViewerRow,
  unitOfDb,
  unitState,
  viewersOfDb,
  waiting,
} from './helpers/rfc633ProjectionFixtures'

const caseUnit = {
  type: 'digital-employee' as const,
  subjectId: 'emp-1',
  unitKind: 'case' as const,
}
const caseFact = { type: 'digital-employee' as const, capability: 'emp-1' }

describeEachProvider('RFC-633 projection store — a task deletion', (harness) => {
  async function seedTree(): Promise<void> {
    const db = harness.db
    // The parent started the child: it lists it and inherits its gate round.
    await seedUnitRow(db, { unitId: 'parent', subjectId: 'wf-1' })
    await seedFactRow(db, { unitId: 'parent', kind: 'execution', rowKey: 'own' })
    await seedFactRow(db, { unitId: 'parent', kind: 'invoked', rowKey: 'child', kRef: 'child' })
    await seedFactRow(db, {
      unitId: 'parent',
      kind: 'gate-round',
      rowKey: 'inherited',
      kRef: 'child',
    })
    await seedFactRow(db, {
      unitId: 'parent',
      kind: 'call-place',
      rowKey: 'call-parent',
      kRef: 'call-parent',
      kSourceTask: 'parent',
    })
    // The child itself.
    await seedUnitRow(db, { unitId: 'child', subjectId: 'wf-2' })
    await seedFactRow(db, { unitId: 'child', kind: 'execution', rowKey: 'own', capability: 'wf-2' })
    await seedFactRow(db, {
      unitId: 'child',
      kind: 'call-place',
      rowKey: 'call-child',
      kRef: 'call-child',
      kSourceTask: 'child',
      capability: 'wf-2',
    })
    await seedViewerRow(db, { unitId: 'child', userId: 'alice' })
    await seedViewerRow(db, { unitId: 'child', userId: 'carol', role: 'collaborator' })
    // A case the child served as a host (a workflow it ran as a tool).
    await seedUnitRow(db, { unitId: 'case-1', ...caseUnit })
    await seedFactRow(db, {
      unitId: 'case-1',
      kind: 'host-ref',
      rowKey: 'child',
      kRef: 'child',
      kStatus: 'present',
      ...caseFact,
    })
    await seedFactRow(db, {
      unitId: 'case-1',
      kind: 'host-ref',
      rowKey: 'host-2',
      kRef: 'host-2',
      kStatus: 'present',
      ...caseFact,
    })
    await seedFactRow(db, {
      unitId: 'case-1',
      kind: 'call-slice',
      rowKey: 'from-child',
      kSourceTask: 'child',
      nCalls: 2,
      ...caseFact,
    })
    await seedFactRow(db, {
      unitId: 'case-1',
      kind: 'call-slice',
      rowKey: 'from-host-2',
      kSourceTask: 'host-2',
      nCalls: 3,
      ...caseFact,
    })
    // A unit that has nothing to do with it.
    await seedUnitRow(db, { unitId: 'other' })
    await seedFactRow(db, { unitId: 'other', kind: 'invoked', rowKey: 'someone', kRef: 'someone' })
  }

  test('the tombstone, the task’s rows gone, what others held of it gone, the holders marked', async () => {
    await seedTree()
    const store = createProjectionStore(harness.db)
    const result = await harness.session.transaction(
      async (tx) => await store.tombstoneInTx(tx, ['child'], T0 + 5),
    )
    expect([...result.referencingUnits].sort((a, b) => (a.unitId < b.unitId ? -1 : 1))).toEqual([
      { unitId: 'case-1', unitKind: 'case', reason: 'transition' },
      { unitId: 'parent', unitKind: 'task', reason: 'transition' },
    ])
    // The scopes the deleted unit's numbers were in.
    expect([...result.scopes].sort()).toEqual(['all', 'capability:workflow:wf-2', 'type:workflow'])

    expect(await unitOfDb(harness.db, 'child')).toMatchObject({
      rowState: 'tombstone',
      deletedAt: T0 + 5,
    })
    expect(await factKeysOfDb(harness.db, 'child')).toEqual([])
    // A tombstone keeps no viewer: a deleted task's calls are for accounts that read every task.
    expect(await viewersOfDb(harness.db, 'child')).toEqual([])

    expect(await factKeysOfDb(harness.db, 'parent')).toEqual([
      'call-place/call-parent',
      'execution/own',
    ])
    const parent = await unitOfDb(harness.db, 'parent')
    expect(parent).toMatchObject({ dirtyReason: 'transition', dirtyFirstAt: T0 + 5 })
    expect(waiting(parent)).toBe(true)

    const caseRows = await factsOfDb(harness.db, 'case-1')
    expect(caseRows.map((row) => `${row.kind}/${row.rowKey}/${String(row.kStatus)}`)).toEqual([
      'call-slice/from-host-2/null',
      'host-ref/child/deleted',
      'host-ref/host-2/present',
    ])
    const marked = await unitOfDb(harness.db, 'case-1')
    expect(marked).toMatchObject({ unitKind: 'case', dirtyReason: 'transition' })
    expect(waiting(marked)).toBe(true)

    const other = await unitOfDb(harness.db, 'other')
    expect(waiting(other)).toBe(false)
    expect(await factKeysOfDb(harness.db, 'other')).toEqual(['invoked/someone'])
  })

  test('a deleted task that was never projected gets a tombstone; a second deletion keeps the first time', async () => {
    const store = createProjectionStore(harness.db)
    const first = await harness.session.transaction(
      async (tx) => await store.tombstoneInTx(tx, ['ghost'], T0),
    )
    expect(first.referencingUnits).toEqual([])
    expect([...first.scopes]).toEqual([])
    expect(await unitOfDb(harness.db, 'ghost')).toMatchObject({
      rowState: 'tombstone',
      unitKind: 'task',
      deletedAt: T0,
    })
    await harness.session.transaction(async (tx) => {
      await store.tombstoneInTx(tx, ['ghost'], T0 + 5)
    })
    expect((await unitOfDb(harness.db, 'ghost')).deletedAt).toBe(T0)
    // Nothing to delete is nothing to do.
    const none = await harness.session.transaction(
      async (tx) => await store.tombstoneInTx(tx, [], T0),
    )
    expect(none.referencingUnits).toEqual([])
  })

  test('a deletion that rolls back leaves the projection as it was', async () => {
    await seedTree()
    const store = createProjectionStore(harness.db)
    await expect(
      harness.session.transaction(async (tx) => {
        await store.tombstoneInTx(tx, ['child'], T0 + 5)
        throw new Error('the deletion failed')
      }),
    ).rejects.toThrow('the deletion failed')
    expect(await unitOfDb(harness.db, 'child')).toMatchObject({
      rowState: 'projected',
      deletedAt: null,
    })
    expect(await factKeysOfDb(harness.db, 'child')).toEqual([
      'call-place/call-child',
      'execution/own',
    ])
    expect(await viewersOfDb(harness.db, 'child')).toEqual(['alice:owner', 'carol:collaborator'])
    expect(await factKeysOfDb(harness.db, 'parent')).toContain('invoked/child')
    expect(waiting(await unitOfDb(harness.db, 'parent'))).toBe(false)
    expect(waiting(await unitOfDb(harness.db, 'case-1'))).toBe(false)
  })

  test('RFC-633 2A P1-1: tombstoneInTx merges extraMarks in one ascending lock pass without deadlock', async () => {
    const db = harness.db
    // 3-level tree where ULIDs sort as `a-grand < b-parent < c-child`, with `a-grand` unprojected
    // so the lock pass must cover both existing and brand-new rows in ascending `unit_id` order.
    await seedUnitRow(db, { unitId: 'b-parent', subjectId: 'wf-1' })
    await seedFactRow(db, {
      unitId: 'b-parent',
      kind: 'invoked',
      rowKey: 'c-child',
      kRef: 'c-child',
    })
    await seedUnitRow(db, { unitId: 'c-child', subjectId: 'wf-2' })
    const store = createProjectionStore(db)
    const [tombstoneRes] = await Promise.all([
      harness.session.transaction(
        async (tx) =>
          await store.tombstoneInTx(tx, ['c-child'], T0 + 10, [
            { unitId: 'a-grand', unitKind: 'task', reason: 'transition' },
            { unitId: 'b-parent', unitKind: 'task', reason: 'transition' },
            // Deleted unit in `extraMarks` must be ignored rather than re-marked dirty.
            { unitId: 'c-child', unitKind: 'task', reason: 'transition' },
          ]),
      ),
      store.mark(
        [
          { unitId: 'a-grand', unitKind: 'task', reason: 'live' },
          { unitId: 'b-parent', unitKind: 'task', reason: 'live' },
          { unitId: 'c-child', unitKind: 'task', reason: 'live' },
        ],
        T0 + 11,
      ),
    ])
    expect(tombstoneRes.deferredMarks).toEqual([])
    expect(await unitOfDb(db, 'c-child')).toMatchObject({ rowState: 'tombstone' })
    const grand = await unitOfDb(db, 'a-grand')
    expect(waiting(grand)).toBe(true)
    expect(grand.dirtyReason).toBe('transition')
    const parent = await unitOfDb(db, 'b-parent')
    expect(waiting(parent)).toBe(true)
    expect(parent.dirtyReason).toBe('transition')
  })
})

describeEachProvider('RFC-633 projection store — a task archive', (harness) => {
  test('archived once; the cases it served keep its rows from now on; a deleted reference stays deleted', async () => {
    const db = harness.db
    await seedUnitRow(db, {
      unitId: 'host',
      rowState: 'non-unit',
      type: null,
      subjectId: null,
      status: null,
    })
    await seedUnitRow(db, { unitId: 'case-1', ...caseUnit })
    await seedFactRow(db, {
      unitId: 'case-1',
      kind: 'host-ref',
      rowKey: 'host',
      kRef: 'host',
      kStatus: 'present',
      ...caseFact,
    })
    await seedUnitRow(db, { unitId: 'case-2', ...caseUnit })
    await seedFactRow(db, {
      unitId: 'case-2',
      kind: 'host-ref',
      rowKey: 'host',
      kRef: 'host',
      kStatus: 'deleted',
      ...caseFact,
    })
    await seedUnitRow(db, { unitId: 'unit' })
    const store = createProjectionStore(db)

    await harness.session.transaction(async (tx) => {
      await store.markArchivedInTx(tx, ['host', 'unit'], T0 + 5)
    })
    expect((await unitOfDb(db, 'host')).archivedAt).toBe(T0 + 5)
    // An archived unit keeps counting: it stays projected.
    expect(await unitOfDb(db, 'unit')).toMatchObject({ rowState: 'projected', archivedAt: T0 + 5 })
    const hostRef = async (caseId: string) =>
      (await factsOfDb(db, caseId)).find((row) => row.kind === 'host-ref')?.kStatus
    expect(await hostRef('case-1')).toBe('archived')
    expect((await unitOfDb(db, 'case-1')).hasArchivedHosts).toBe(true)
    expect(await hostRef('case-2')).toBe('deleted')
    expect((await unitOfDb(db, 'case-2')).hasArchivedHosts).toBe(false)

    await harness.session.transaction(async (tx) => {
      await store.markArchivedInTx(tx, ['unit'], T0 + 9)
    })
    expect((await unitOfDb(db, 'unit')).archivedAt).toBe(T0 + 5)
  })

  test('an archive that rolls back stamps nothing', async () => {
    await seedUnitRow(harness.db, { unitId: 'unit' })
    const store = createProjectionStore(harness.db)
    await expect(
      harness.session.transaction(async (tx) => {
        await store.markArchivedInTx(tx, ['unit'], T0 + 5)
        throw new Error('the archive failed')
      }),
    ).rejects.toThrow('the archive failed')
    expect((await unitOfDb(harness.db, 'unit')).archivedAt).toBeNull()
  })
})

describeEachProvider(
  'RFC-633 projection store — what the archive readiness rule reads',
  (harness) => {
    test('current, failed, terminal and projection times; a host task through its case', async () => {
      const db = harness.db
      await seedUnitRow(db, {
        unitId: 'current',
        dirtySeq: 2,
        projectedSeq: 2,
        terminalAt: T0,
        lastProjectedAt: T0 + 1,
      })
      await seedUnitRow(db, {
        unitId: 'stale',
        dirtySeq: 3,
        projectedSeq: 2,
        terminalAt: T0,
        lastProjectedAt: T0 + 1,
      })
      await seedUnitRow(db, {
        unitId: 'given-up',
        dirtySeq: 4,
        projectedSeq: 3,
        failures: 5,
        failureState: 'failed',
        terminalAt: T0,
      })
      await seedUnitRow(db, {
        unitId: 'case-1',
        ...caseUnit,
        dirtySeq: 1,
        projectedSeq: 1,
        status: 'active',
      })
      await seedFactRow(db, {
        unitId: 'case-1',
        kind: 'host-ref',
        rowKey: 'host',
        kRef: 'host',
        kStatus: 'present',
        ...caseFact,
      })

      const { rows, hostOf } = await createProjectionStore(db).readiness([
        'current',
        'stale',
        'given-up',
        'host',
        'never-projected',
      ])
      expect(Object.fromEntries(hostOf)).toEqual({ host: 'case-1' })
      expect([...rows.keys()].sort()).toEqual(['case-1', 'current', 'given-up', 'stale'])
      expect(rows.get('current')).toEqual({
        unitId: 'current',
        rowState: 'projected',
        hostCaseId: null,
        current: true,
        failed: false,
        terminalAt: T0,
        lastProjectedAt: T0 + 1,
      })
      expect(rows.get('stale')).toMatchObject({ current: false, failed: false })
      expect(rows.get('given-up')).toMatchObject({ current: false, failed: true })
      expect(rows.get('case-1')).toMatchObject({ current: true, terminalAt: null })
      expect(await unitState(db, 'never-projected')).toBeNull()
    })

    // Takeover review (2026-12-02), D-F2: a host task is projected (as a task of no unit) before
    // its case has written the `host-ref` row that names it — until then nothing tied the two
    // together, the task looked like any finished task, and archiving it took its calls out of
    // the case for good. Its own row names the case, and the case's row is read with it.
    test('a host task names its case itself, before the case has a reference to it', async () => {
      const db = harness.db
      const marker = { rowState: 'non-unit' as const, type: null, status: null }
      await seedUnitRow(db, {
        unitId: 'host-early',
        ...marker,
        subjectId: 'case-early',
        terminalAt: T0,
        lastProjectedAt: T0 + 1,
      })
      // A task of a retired kind belongs to no case.
      await seedUnitRow(db, {
        unitId: 'retired',
        ...marker,
        subjectId: null,
        terminalAt: T0,
        lastProjectedAt: T0 + 1,
      })
      // The case is waiting to be projected; it has no rows yet.
      await seedUnitRow(db, {
        unitId: 'case-early',
        rowState: 'placeholder',
        unitKind: 'case',
        type: null,
        subjectId: null,
        status: null,
        dirtySeq: 1,
        projectedSeq: 0,
      })
      // Another host task whose case has no row at all.
      await seedUnitRow(db, {
        unitId: 'host-orphan',
        ...marker,
        subjectId: 'case-unknown',
        terminalAt: T0,
        lastProjectedAt: T0 + 1,
      })

      const { rows, hostOf } = await createProjectionStore(db).readiness([
        'host-early',
        'retired',
        'host-orphan',
      ])
      expect([...hostOf]).toEqual([])
      expect(rows.get('host-early')).toMatchObject({
        rowState: 'non-unit',
        hostCaseId: 'case-early',
      })
      expect(rows.get('retired')).toMatchObject({ rowState: 'non-unit', hostCaseId: null })
      expect(rows.get('host-orphan')?.hostCaseId).toBe('case-unknown')
      // The case named is read too; one that has no row is simply not there.
      expect(rows.get('case-early')).toMatchObject({
        rowState: 'placeholder',
        hostCaseId: null,
        current: false,
      })
      expect(rows.has('case-unknown')).toBe(false)
    })
  },
)

describeEachProvider('RFC-633 projection store — what holds a task', (harness) => {
  async function seedHolders(): Promise<void> {
    const db = harness.db
    // `invoked` lists every descendant, however deep: the grandparent lists the child too.
    await seedUnitRow(db, { unitId: 'grand', subjectId: 'wf-0' })
    await seedFactRow(db, {
      unitId: 'grand',
      kind: 'invoked',
      rowKey: 'parent',
      kRef: 'parent',
      capability: 'wf-0',
    })
    await seedFactRow(db, {
      unitId: 'grand',
      kind: 'invoked',
      rowKey: 'child',
      kRef: 'child',
      capability: 'wf-0',
    })
    await seedUnitRow(db, { unitId: 'parent', subjectId: 'wf-1' })
    await seedFactRow(db, { unitId: 'parent', kind: 'invoked', rowKey: 'child', kRef: 'child' })
    await seedUnitRow(db, { unitId: 'child', subjectId: 'wf-2' })
    await seedUnitRow(db, { unitId: 'case-1', ...caseUnit })
    await seedFactRow(db, {
      unitId: 'case-1',
      kind: 'host-ref',
      rowKey: 'host',
      kRef: 'host',
      kStatus: 'present',
      ...caseFact,
    })
    await seedUnitRow(db, {
      unitId: 'host',
      rowState: 'non-unit',
      type: null,
      subjectId: null,
      status: null,
    })
    await seedUnitRow(db, {
      unitId: 'pending',
      rowState: 'placeholder',
      type: null,
      subjectId: null,
      status: null,
    })
  }

  test('the units that started a task and the cases it serves as a host', async () => {
    await seedHolders()
    const store = createProjectionStore(harness.db)
    const holders = await store.holders(['child', 'host', 'lonely'])
    expect([...holders.tasks].sort()).toEqual(['grand', 'parent'])
    expect([...holders.cases]).toEqual(['case-1'])
    // The same inside the caller's transaction.
    const inTx = await harness.session.transaction(async (tx) => await store.holders(['child'], tx))
    expect([...inTx.tasks].sort()).toEqual(['grand', 'parent'])
    expect(await store.holders([])).toEqual({ tasks: [], cases: [] })
  })

  test('the scopes holding a task’s calls: everything, its own unit’s, and those of every unit holding it', async () => {
    await seedHolders()
    const store = createProjectionStore(harness.db)
    expect([...(await store.scopesOfTasks(['child']))].sort()).toEqual([
      'all',
      'capability:workflow:wf-0',
      'capability:workflow:wf-1',
      'capability:workflow:wf-2',
      'type:workflow',
    ])
    // A host task belongs to no unit: its calls are its case's.
    expect([...(await store.scopesOfTasks(['host']))].sort()).toEqual([
      'all',
      'capability:digital-employee:emp-1',
      'type:digital-employee',
    ])
    // A task not projected yet, or no task at all: everything still moves.
    expect([...(await store.scopesOfTasks(['pending']))]).toEqual(['all'])
    expect([...(await store.scopesOfTasks([]))]).toEqual(['all'])
  })
})
