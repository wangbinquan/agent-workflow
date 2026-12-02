// RFC-633 §14 item 6 (design/RFC-633-observability-complete-live-statistics/design.md §7.1, §3.4) —
// the statistics projection's retention and its saved definitions, on both engines.
//
// Why this test exists: the projection outlives the tasks it was built from (archived units are
// only there), so nothing but this purge ever removes its rows. Remove too much and an interrupted
// unit that can still be resumed vanishes from "当前", or a stage catalogue a kept unit is read
// with is gone; remove too little and the tables grow without bound. Design §7.1:
//   删：终态时刻早于 now − 366 天的单元及其事实行与可见者行；删除时刻早于 now − 366 天的墓碑；
//       终态时刻早于 now − 366 天的 non-unit 标记；不再被引用的定义行。
//   不删：未进入终态的单元；已中断且未归档的单元。
// This file locks each line of that table, the chunking by `limit`, and that a projection saves
// one definition per (kind, subject, revision), replaced by a later write and read back by key.
import { expect, test } from 'bun:test'

import { PROJECTION_RETENTION_MS } from '@/modules/run-observability/application/projection/jobs'
import { createProjectionStore } from '@/modules/run-observability/infrastructure/projection/projectionStore'
import { describeEachProvider } from './helpers/eachProvider'
import {
  DAY_MS,
  T0,
  definitionsOfDb,
  factKeysOfDb,
  mark,
  projectedOf,
  projectedOutcome,
  seedDefinitionRow,
  seedFactRow,
  seedUnitRow,
  seedViewerRow,
  unitState,
  viewersOfDb,
} from './helpers/rfc633ProjectionFixtures'
import { factsOf, unitOf } from './helpers/rfc630ProcessBuilders'

const NOW = T0 + 400 * DAY_MS
const FLOOR = NOW - PROJECTION_RETENTION_MS

describeEachProvider('RFC-633 projection store — retention', (harness) => {
  const purge = (limit = 1_000) =>
    createProjectionStore(harness.db).purge({ floor: FLOOR, now: NOW, limit })
  const present = async (ids: readonly string[]) => {
    const out: string[] = []
    for (const id of ids) if ((await unitState(harness.db, id)) !== null) out.push(id)
    return out
  }

  test('units that ended before the floor go with their rows and viewers; unfinished, interrupted and recent ones stay', async () => {
    const db = harness.db
    await seedUnitRow(db, { unitId: 'old-done', terminalAt: FLOOR - 1 })
    await seedFactRow(db, { unitId: 'old-done', kind: 'execution', rowKey: 'own' })
    await seedViewerRow(db, { unitId: 'old-done', userId: 'alice' })
    await seedUnitRow(db, { unitId: 'old-failed', status: 'failed', terminalAt: FLOOR - DAY_MS })
    await seedUnitRow(db, {
      unitId: 'old-archived',
      terminalAt: FLOOR - 1,
      archivedAt: FLOOR + DAY_MS,
    })
    await seedUnitRow(db, {
      unitId: 'old-interrupted-archived',
      status: 'interrupted',
      terminalAt: FLOOR - 1,
      archivedAt: FLOOR,
    })
    await seedUnitRow(db, { unitId: 'old-tombstone', rowState: 'tombstone', deletedAt: FLOOR - 1 })
    // Kept.
    await seedUnitRow(db, { unitId: 'recent-done', terminalAt: FLOOR + 1 })
    await seedFactRow(db, { unitId: 'recent-done', kind: 'execution', rowKey: 'own' })
    await seedUnitRow(db, {
      unitId: 'running',
      status: 'active',
      startedAt: FLOOR - 100 * DAY_MS,
      terminalAt: null,
    })
    // Still in "当前" and can be resumed, however old.
    await seedUnitRow(db, {
      unitId: 'old-interrupted',
      status: 'interrupted',
      startedAt: FLOOR - 30 * DAY_MS,
      terminalAt: FLOOR - DAY_MS,
    })
    await seedUnitRow(db, {
      unitId: 'recent-tombstone',
      rowState: 'tombstone',
      deletedAt: FLOOR + 1,
    })
    await seedUnitRow(db, {
      unitId: 'placeholder',
      rowState: 'placeholder',
      type: null,
      subjectId: null,
      status: null,
      dirtySeq: 1,
    })

    expect(await purge()).toBe(5)
    expect(
      await present([
        'old-done',
        'old-failed',
        'old-archived',
        'old-interrupted-archived',
        'old-tombstone',
      ]),
    ).toEqual([])
    expect(
      await present([
        'recent-done',
        'running',
        'old-interrupted',
        'recent-tombstone',
        'placeholder',
      ]),
    ).toEqual(['recent-done', 'running', 'old-interrupted', 'recent-tombstone', 'placeholder'])
    expect(await factKeysOfDb(db, 'old-done')).toEqual([])
    expect(await viewersOfDb(db, 'old-done')).toEqual([])
    expect(await factKeysOfDb(db, 'recent-done')).toEqual(['execution/own'])
    expect(await purge()).toBe(0)
  })

  test('a task of no unit that ended before the floor goes too', async () => {
    const marker = { rowState: 'non-unit' as const, type: null, subjectId: null, status: null }
    await seedUnitRow(harness.db, { unitId: 'old-marker', ...marker, terminalAt: FLOOR - 1 })
    await seedViewerRow(harness.db, { unitId: 'old-marker', userId: 'dave' })
    await seedUnitRow(harness.db, { unitId: 'recent-marker', ...marker, terminalAt: FLOOR + 1 })
    await seedUnitRow(harness.db, { unitId: 'open-marker', ...marker, terminalAt: null })
    expect(await purge()).toBe(1)
    expect(await present(['old-marker', 'recent-marker', 'open-marker'])).toEqual([
      'recent-marker',
      'open-marker',
    ])
    expect(await viewersOfDb(harness.db, 'old-marker')).toEqual([])
  })

  // Takeover review (2026-12-02), A-F5: a unit that was never projected and was given up has no
  // terminal moment, so nothing ever removed its row — and it was counted as "统计没能算出" on
  // every page for good. It goes a retention period after it was given up.
  test('a unit given up before it was ever projected goes a retention period after it failed', async () => {
    const givenUp = {
      rowState: 'placeholder' as const,
      type: null,
      subjectId: null,
      status: null,
      failures: 5,
      failureState: 'failed' as const,
    }
    await seedUnitRow(harness.db, { unitId: 'old-given-up', ...givenUp, failedAt: FLOOR - 1 })
    await seedViewerRow(harness.db, { unitId: 'old-given-up', userId: 'alice' })
    await seedUnitRow(harness.db, { unitId: 'recent-given-up', ...givenUp, failedAt: FLOOR + 1 })
    // Still being tried: not given up, however long it has waited.
    await seedUnitRow(harness.db, {
      unitId: 'still-trying',
      rowState: 'placeholder',
      type: null,
      subjectId: null,
      status: null,
      failures: 3,
      dirtySeq: 1,
      dirtyFirstAt: FLOOR - DAY_MS,
    })
    const store = createProjectionStore(harness.db)
    expect((await store.backlog(NOW)).failedUnits).toBe(2)
    expect(await purge()).toBe(1)
    expect(await present(['old-given-up', 'recent-given-up', 'still-trying'])).toEqual([
      'recent-given-up',
      'still-trying',
    ])
    expect(await viewersOfDb(harness.db, 'old-given-up')).toEqual([])
    expect((await store.backlog(NOW)).failedUnits).toBe(1)
  })

  // Takeover review (2026-12-02), A-F5: an archived unit's task is gone — nothing can compute it
  // again, the daily retry leaves it alone, and counting it as failing would never end.
  test('a unit given up and then archived is not counted as failing, nor tried again', async () => {
    await seedUnitRow(harness.db, {
      unitId: 'failed-archived',
      failures: 5,
      failureState: 'failed',
      failedAt: NOW - 3 * DAY_MS,
      terminalAt: NOW - 10 * DAY_MS,
      archivedAt: NOW - DAY_MS,
    })
    await seedUnitRow(harness.db, {
      unitId: 'failed',
      failures: 5,
      failureState: 'failed',
      failedAt: NOW - 3 * DAY_MS,
      terminalAt: NOW - 10 * DAY_MS,
    })
    const store = createProjectionStore(harness.db)
    expect((await store.backlog(NOW)).failedUnits).toBe(1)
    expect(await store.retryFailed({ cutoff: NOW - DAY_MS, now: NOW, limit: 100 })).toBe(1)
    expect((await unitState(harness.db, 'failed'))?.dirtyReason).toBe('review')
    expect((await unitState(harness.db, 'failed-archived'))?.dirtyReason ?? null).toBeNull()
    expect((await store.backlog(NOW)).failedUnits).toBe(0)
  })

  test('at most `limit` units go in one call; the next call goes on', async () => {
    for (const id of ['old-1', 'old-2', 'old-3'])
      await seedUnitRow(harness.db, { unitId: id, terminalAt: FLOOR - DAY_MS })
    expect(await purge(2)).toBe(2)
    expect(await purge(2)).toBe(1)
    expect(await purge(2)).toBe(0)
    expect(await present(['old-1', 'old-2', 'old-3'])).toEqual([])
  })

  test('a definition no unit has written for a retention period goes; a fresh one stays', async () => {
    await seedUnitRow(harness.db, {
      unitId: 'old-done',
      subjectId: 'wf-gone',
      terminalAt: FLOOR - DAY_MS,
    })
    await seedDefinitionRow(harness.db, {
      subjectId: 'wf-gone',
      revision: 1,
      updatedAt: FLOOR - DAY_MS,
    })
    await seedUnitRow(harness.db, { unitId: 'recent', subjectId: 'wf-1', terminalAt: NOW - DAY_MS })
    await seedDefinitionRow(harness.db, { subjectId: 'wf-1', revision: 1, updatedAt: NOW - DAY_MS })
    await purge()
    expect(await definitionsOfDb(harness.db)).toEqual(['workflow:wf-1@1'])
  })

  test('a definition no unit references goes on a later run, even when that run removes no unit', async () => {
    // Its units went on an earlier run; this one has none to remove.
    await seedDefinitionRow(harness.db, {
      subjectId: 'wf-gone',
      revision: 1,
      updatedAt: FLOOR - DAY_MS,
    })
    await seedUnitRow(harness.db, { unitId: 'recent', subjectId: 'wf-1', terminalAt: NOW - DAY_MS })
    await seedDefinitionRow(harness.db, { subjectId: 'wf-1', revision: 1, updatedAt: NOW - DAY_MS })
    expect(await purge()).toBe(0)
    expect(await definitionsOfDb(harness.db)).toEqual(['workflow:wf-1@1'])
  })

  test('a definition that a kept unit is read with stays, however long ago it was written', async () => {
    // An interrupted unit stays in "当前" until it is archived; its stages are named by its
    // definition (design §2.2 #3), which was last written when it was last projected.
    await seedUnitRow(harness.db, {
      unitId: 'old-interrupted',
      status: 'interrupted',
      subjectId: 'wf-interrupted',
      subjectRevision: 1,
      startedAt: FLOOR - 20 * DAY_MS,
      terminalAt: FLOOR - 10 * DAY_MS,
      lastProjectedAt: FLOOR - 10 * DAY_MS,
    })
    await seedDefinitionRow(harness.db, {
      subjectId: 'wf-interrupted',
      revision: 1,
      updatedAt: FLOOR - 10 * DAY_MS,
    })
    // Something else goes on this run.
    await seedUnitRow(harness.db, {
      unitId: 'old-done',
      subjectId: 'wf-gone',
      terminalAt: FLOOR - DAY_MS,
    })
    expect(await purge()).toBe(1)
    expect(await present(['old-interrupted'])).toEqual(['old-interrupted'])
    expect(await definitionsOfDb(harness.db)).toEqual(['workflow:wf-interrupted@1'])
  })

  test('RFC-633 R3 P1-1: employee-type definitions paginate keyset, match case-sensitively, and purge unreferenced entries', async () => {
    // 105 digital-employee units referencing lowercase `typea@2` (> PAGE_SIZE=100) plus 1 unit at
    // `emp-999` referencing `TypeA@2`, so verifying `TypeA@2` via case-insensitive LIKE must cross
    // a keyset page boundary (`PAGE_SIZE=100`) to find the exact case-sensitive match at row 106,
    // while `TypeA@1` and `TYPEA@2` (no exact match across all 106 rows) are purged.
    for (let i = 0; i < 105; i += 1) {
      await seedUnitRow(harness.db, {
        unitId: `emp-${String(i).padStart(3, '0')}`,
        type: 'digital-employee',
        subjectId: 'emp-1',
        terminalAt: NOW - DAY_MS,
        typeJson: JSON.stringify({ typeId: 'typea', typeRevision: 2 }),
      })
    }
    await seedUnitRow(harness.db, {
      unitId: 'emp-999',
      type: 'digital-employee',
      subjectId: 'emp-2',
      terminalAt: NOW - DAY_MS,
      typeJson: JSON.stringify({ typeId: 'TypeA', typeRevision: 2 }),
    })
    // Same ASCII letters as `typea` / `TypeA`, different case (`TYPEA`) -> must be purged!
    await seedDefinitionRow(harness.db, {
      subjectKind: 'employee-type',
      subjectId: 'TYPEA',
      revision: 2,
      updatedAt: FLOOR - DAY_MS,
    })
    // Referenced lowercase `typea@2` (hit on page 1) -> kept!
    await seedDefinitionRow(harness.db, {
      subjectKind: 'employee-type',
      subjectId: 'typea',
      revision: 2,
      updatedAt: FLOOR - DAY_MS,
    })
    // Referenced `TypeA@2` (hit only on page 2 after skipping 105 lowercase `typea` rows) -> kept!
    await seedDefinitionRow(harness.db, {
      subjectKind: 'employee-type',
      subjectId: 'TypeA',
      revision: 2,
      updatedAt: FLOOR - DAY_MS,
    })
    // Same typeId with unreferenced revision -> purged!
    await seedDefinitionRow(harness.db, {
      subjectKind: 'employee-type',
      subjectId: 'typea',
      revision: 1,
      updatedAt: FLOOR - DAY_MS,
    })
    expect(await purge()).toBe(0)
    expect(await definitionsOfDb(harness.db)).toEqual([
      'employee-type:TypeA@2',
      'employee-type:typea@2',
    ])
  })
})

describeEachProvider('RFC-633 projection store — definitions', (harness) => {
  test('a projection saves one definition per key; a later one replaces its catalogue; read by key', async () => {
    const store = createProjectionStore(harness.db)
    const projectWith = async (unitId: string, catalog: unknown, at: number) => {
      await store.mark([mark(unitId, 'transition')], at)
      const claimed = (
        await store.claim({
          owner: 'slice',
          now: at + 1,
          leaseMs: 60_000,
          throttleMs: 2_000,
          live: 10,
          background: 10,
        })
      ).find((unit) => unit.unitId === unitId)!
      const projected = projectedOf(factsOf({ unit: unitOf({ id: unitId, taskId: unitId }) }), {
        definitions: [{ subjectKind: 'workflow', subjectId: 'wf-1', revision: 1, catalog }],
      })
      await store.write([projectedOutcome(claimed, projected)], at + 2)
    }
    await projectWith('u1', { definition: { nodes: ['a'] } }, T0)
    expect(
      await store.definitions([{ subjectKind: 'workflow', subjectId: 'wf-1', revision: 1 }]),
    ).toEqual([
      {
        subjectKind: 'workflow',
        subjectId: 'wf-1',
        revision: 1,
        catalog: { definition: { nodes: ['a'] } },
      },
    ])

    await projectWith('u2', { definition: { nodes: ['a', 'b'] } }, T0 + 10)
    expect(await definitionsOfDb(harness.db)).toEqual(['workflow:wf-1@1'])
    expect(
      (await store.definitions([{ subjectKind: 'workflow', subjectId: 'wf-1', revision: 1 }]))[0]
        ?.catalog,
    ).toEqual({ definition: { nodes: ['a', 'b'] } })

    expect(
      await store.definitions([
        { subjectKind: 'workflow', subjectId: 'wf-1', revision: 2 },
        { subjectKind: 'employee-type', subjectId: 'wf-1', revision: 1 },
      ]),
    ).toEqual([])
    expect(await store.definitions([])).toEqual([])
  })
})
